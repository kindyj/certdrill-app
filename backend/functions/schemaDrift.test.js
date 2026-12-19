const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { checkSchemaDrift, MIGRATIONS_DIR } = require('./schemaDrift');

// Regression tests for issues #115 / #116.
//
// The property pinned here: `ok` is returned ONLY when the check actually ran and
// actually found every shipped migration applied. A check that could not run reports
// `unknown`, never `ok`.

const fakePool = (rows) => ({ query: async () => ({ rows }) });
const throwingPool = (msg) => ({ query: async () => { throw new Error(msg); } });

// The real migration filenames this build ships with — used so the tests can't drift
// from reality the way a hand-written fixture would.
const shipped = fs.readdirSync(MIGRATIONS_DIR)
    .filter(f => f.endsWith('.js'))
    .map(f => f.replace(/\.js$/, ''));

test('the deployed build actually contains migration files', () => {
    // Guard against vacuity: every test below is meaningless if migrations/ is empty,
    // and an empty dir in a real deploy is itself the thing we must not call "ok".
    assert.ok(shipped.length > 0, 'no migration files found — the rest of this suite proves nothing');
});

test('all shipped migrations applied -> ok', async () => {
    const res = await checkSchemaDrift(fakePool(shipped.map(name => ({ name }))));
    assert.equal(res.status, 'ok');
    assert.deepEqual(res.pending, []);
});

test('a missing migration -> drift, and names it', async () => {
    // Exactly the #114 shape: the newest migration shipped but was never applied.
    const missing = shipped[shipped.length - 1];
    const applied = shipped.slice(0, -1).map(name => ({ name }));
    const res = await checkSchemaDrift(fakePool(applied));
    assert.equal(res.status, 'drift');
    assert.deepEqual(res.pending, [missing]);
});

test('several missing migrations are all reported, sorted', async () => {
    const res = await checkSchemaDrift(fakePool(shipped.slice(0, -2).map(name => ({ name }))));
    assert.equal(res.status, 'drift');
    assert.equal(res.pending.length, 2);
    assert.deepEqual(res.pending, [...res.pending].sort());
});

test('extra migrations on the DB that this build lacks are NOT drift', async () => {
    // Rolling back the app without rolling back the DB. The deployed code cannot need
    // a column it does not ship a migration for, so this is not a fault.
    const applied = [...shipped, '29990101000000_from_a_newer_build'].map(name => ({ name }));
    const res = await checkSchemaDrift(fakePool(applied));
    assert.equal(res.status, 'ok');
});

// --- the fail-loud-not-open half ---

test('an unreadable pgmigrations table -> unknown, NOT ok', async () => {
    const res = await checkSchemaDrift(throwingPool('relation "pgmigrations" does not exist'));
    assert.equal(res.status, 'unknown');
    assert.notEqual(res.status, 'ok');
    assert.match(res.error, /pgmigrations/);
});

test('a dropped connection during the check -> unknown, NOT ok', async () => {
    const res = await checkSchemaDrift(throwingPool('Connection terminated unexpectedly'));
    assert.equal(res.status, 'unknown');
    assert.match(res.error, /Connection terminated/);
});

test('a build shipped with NO migrations -> unknown, NOT ok', async () => {
    // The subtle one. An empty directory trivially satisfies "every shipped migration
    // is applied", so a naive implementation returns ok — reporting a healthy schema
    // for a build whose migrations went missing. It must report unknown instead.
    const tmp = path.join(MIGRATIONS_DIR, '..', '__empty_migrations_probe__');
    fs.mkdirSync(tmp, { recursive: true });
    try {
        const mod = path.join(__dirname, 'schemaDrift.js');
        const src = fs.readFileSync(mod, 'utf8').replace(
            "path.join(__dirname, '..', 'migrations')",
            JSON.stringify(tmp)
        );
        const probePath = path.join(__dirname, '__schemaDriftProbe.js');
        fs.writeFileSync(probePath, src);
        try {
            const probe = require(probePath);
            const res = await probe.checkSchemaDrift(fakePool([]));
            assert.equal(res.status, 'unknown');
            assert.match(res.error, /no migration files/);
        } finally {
            delete require.cache[require.resolve(probePath)];
            fs.rmSync(probePath, { force: true });
        }
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});
