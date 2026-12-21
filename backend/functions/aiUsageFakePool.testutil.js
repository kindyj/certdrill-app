// A stateful stand-in for the PostgreSQL behaviour the scheduled-cap code relies on.
// Not a test file itself (node --test does not pick up *.testutil.js).
//
// It holds ai_usage rows and runs the statements the code ships by INTERPRETING them,
// so a guard that lives in SQL is tested by what it does, not by how it is spelled.
// It understands only the statement forms the code uses and throws on any other
// ai_usage or transaction statement, so a changed query fails loudly instead of being
// answered with a guess.
//
// What it models, because the claim depends on each:
//   - a clock (`pool.now`) standing in for the database's NOW();
//   - transactions on a client from connect(): inserts made inside one are invisible
//     to other connections until COMMIT and are discarded on ROLLBACK or on
//     release(err), as under READ COMMITTED;
//   - pg_advisory_xact_lock as a real wait, held until the transaction ends;
//   - a yield before every statement, so two concurrent callers interleave the way
//     two connections do, and a missing lock shows up as a double claim;
//   - pg-pool's rule that releasing a client twice throws.
//
// Statements that do not touch ai_usage or a transaction (topic lookups and the
// like) are answered by `other(text, params)`, which defaults to no rows. `failOn`
// (a regex) makes any matching statement throw, to test the error paths.

const { EventEmitter } = require('node:events');

const norm = (text) => text.replace(/\s+/g, ' ').trim();

const utcMidnight = (d) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

const COUNT_PREFIX = 'SELECT COUNT(*)::int AS made FROM ai_usage WHERE ';
const CLAUSES = {
    'endpoint = ANY($1::text[])': (row, params) => params[0].includes(row.endpoint),
    'user_id IS NULL': (row) => row.user_id === null,
    "created_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'":
        (row, _params, now) => row.created_at >= utcMidnight(now),
};

function createAiUsagePool({ now, usage = [], other = () => [], failOn = null, lockBusy = false } = {}) {
    const rows = usage.map((u, i) => ({
        id: i + 1, user_id: null, duration_ms: null, ...u, created_at: new Date(u.created_at),
    }));
    let nextId = rows.length + 1;

    let lockHolder = null;      // the transaction holding the advisory lock
    let lockTail = Promise.resolve();
    const pending = new Set();

    const pool = {
        now: new Date(now),
        rows,
        log: [],                // every statement, in order: { text, params, conn }
        connects: 0,
        clients: [],            // every client connect() handed out (EventEmitters)
        releases: [],           // the argument each release() got
        idle: async () => {
            while (pending.size) await Promise.allSettled([...pending]);
        },
    };

    const releaseLock = (txn) => {
        if (lockHolder === txn) {
            lockHolder = null;
            txn.unlock();
        }
    };

    async function run(text, params = [], txn = null, conn = 'pool') {
        await new Promise((resolve) => setImmediate(resolve));
        const sql = norm(text);
        pool.log.push({ text: sql, params, conn });
        if (failOn && failOn.test(sql)) throw new Error('fake pool: induced failure');

        if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
            if (!txn) throw new Error(`fake pool: ${sql} outside a client`);
            if (sql === 'BEGIN') { txn.open = true; txn.inserted = []; return { rows: [] }; }
            if (sql === 'COMMIT') rows.push(...txn.inserted);
            txn.open = false;
            txn.inserted = [];
            releaseLock(txn);
            return { rows: [] };
        }

        if (sql === "SET LOCAL lock_timeout = '10s'") {
            if (!txn?.open) throw new Error('fake pool: SET LOCAL outside a transaction');
            txn.lockTimeout = true;
            return { rows: [] };
        }

        if (sql === 'SELECT pg_advisory_xact_lock($1, $2)') {
            if (!txn?.open) throw new Error('fake pool: advisory xact lock outside a transaction');
            // `lockBusy` models the lock being held elsewhere for longer than the
            // wait the claim allows itself: with a lock_timeout set the wait ends in
            // SQLSTATE 55P03, and without one it would wait forever.
            if (lockBusy) {
                if (!txn.lockTimeout) throw new Error('fake pool: would wait forever on the lock (no lock_timeout set)');
                throw Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
            }
            // First come, first served: wait for the previous holder's transaction to end.
            const previous = lockTail;
            let unlock;
            lockTail = new Promise((resolve) => { unlock = resolve; });
            await previous;
            lockHolder = txn;
            txn.unlock = unlock;
            return { rows: [{ pg_advisory_xact_lock: '' }] };
        }

        if (sql.startsWith(COUNT_PREFIX)) {
            const clauses = sql.slice(COUNT_PREFIX.length).split(' AND ');
            const tests = clauses.map((c) => {
                if (!CLAUSES[c]) throw new Error(`fake pool: unrecognised ai_usage clause: ${c}`);
                return CLAUSES[c];
            });
            const visible = txn?.open ? [...rows, ...txn.inserted] : rows;
            const made = visible.filter((row) => tests.every((t) => t(row, params, pool.now))).length;
            return { rows: [{ made }] };
        }

        if (sql === 'INSERT INTO ai_usage (user_id, endpoint) VALUES (NULL, $1) RETURNING id') {
            const row = { id: nextId++, user_id: null, endpoint: params[0], created_at: new Date(pool.now), duration_ms: null };
            if (txn?.open) txn.inserted.push(row);
            else rows.push(row);
            return { rows: [{ id: row.id }] };
        }

        if (sql === 'INSERT INTO ai_usage (user_id, endpoint, duration_ms) VALUES (NULL, $1, $2)') {
            rows.push({ id: nextId++, user_id: null, endpoint: params[0], created_at: new Date(pool.now), duration_ms: params[1] });
            return { rows: [] };
        }

        if (sql === 'UPDATE ai_usage SET duration_ms = $1 WHERE id = $2') {
            const row = rows.find((r) => r.id === params[1]);
            if (row) row.duration_ms = params[0];
            return { rows: [], rowCount: row ? 1 : 0 };
        }

        if (/ai_usage|pg_advisory/i.test(sql)) throw new Error(`fake pool: unrecognised statement: ${sql}`);
        return { rows: await other(sql, params) };
    }

    const track = (promise) => {
        pending.add(promise);
        promise.then(() => pending.delete(promise), () => pending.delete(promise));
        return promise;
    };

    pool.query = (text, params) => track(run(text, params));

    pool.connect = async () => {
        pool.connects += 1;
        const conn = `client${pool.connects}`;
        const txn = { open: false, inserted: [], unlock: () => {} };
        let released = false;
        const client = Object.assign(new EventEmitter(), {
            query: (text, params) => track(run(text, params, txn, conn)),
            release: (err) => {
                if (released) throw new Error('Release called on client which has already been released to the pool.');
                released = true;
                pool.releases.push(err);
                // A discarded connection ends its transaction: nothing it inserted
                // survives, and its lock is freed.
                txn.open = false;
                txn.inserted = [];
                releaseLock(txn);
            },
        });
        pool.clients.push(client);
        return client;
    };

    pool.addUsage = (endpoint, { user_id = null } = {}) => {
        rows.push({ id: nextId++, user_id, endpoint, created_at: new Date(pool.now), duration_ms: null });
    };

    pool.scheduledRows = () => rows.filter((r) => r.endpoint.startsWith('cron_'));

    return pool;
}

module.exports = { createAiUsagePool, utcMidnight };
