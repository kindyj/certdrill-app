const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { listenForFetch } = require('./listenForFetch.testutil');

// Wiring tests for #115 / #116.
//
// schemaDrift.test.js pins the pure function. That is not enough: the function could be
// perfect and still be mounted wrong, which is the #66 failure exactly (a correct guard,
// mounted wrong, shipping green) and the #100 failure (a guard not called at all).
//
// server.js calls app.listen() on require, so it can never be imported by a test. So lift the LITERAL
// route handlers out of server.js at runtime and execute them against app.listen(0) over
// real HTTP. Deleting or altering those routes in server.js therefore fails these tests,
// which a hand-rebuilt harness would not.
//
// THE LOAD-BEARING ASSERTION IS THAT /health STAYS 200 UNDER DRIFT. The hosting
// platform's health probe uses /health and replaces an instance that fails it, so a
// 503 there would restart the app over a schema mismatch. /ready carries the loud
// signal instead.

const SERVER = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

// Extract `app.get('<route>', ...)` through its terminating `});` at column 0.
function extractRoute(route) {
    const start = SERVER.indexOf(`app.get('${route}'`);
    assert.notEqual(start, -1, `server.js no longer mounts ${route} — did it get removed?`);
    const end = SERVER.indexOf('\n});', start);
    assert.notEqual(end, -1, `could not find the end of the ${route} handler`);
    return SERVER.slice(start, end + 4);
}

// Build a live server from the real source, with an injected pool + drift result.
async function mount({ driftResult, poolThrows, applied = [], paused = false, generation = 'running', review = 'running', scheduledDailyCap = null, paywall = false }) {
    const app = express();
    const pool = {
        query: async () => {
            if (poolThrows) throw new Error(poolThrows);
            return { rows: [] };
        },
    };
    const checkSchemaDrift = async () => driftResult;
    const listAppliedMigrations = async () => applied;
    const aiJobs = { generation: paused ? 'paused' : generation, review };
    const readAiJobHealth = async () => aiJobs;
    const getScheduledDailyCap = () => scheduledDailyCap;
    const isPaywallEnabled = () => paywall;

    const mountRoutes = new Function(
        'app', 'pool', 'checkSchemaDrift', 'listAppliedMigrations', 'readAiJobHealth', 'getScheduledDailyCap', 'isPaywallEnabled',
        extractRoute('/health') + '\n' + extractRoute('/ready')
    );
    mountRoutes(app, pool, checkSchemaDrift, listAppliedMigrations, readAiJobHealth, getScheduledDailyCap, isPaywallEnabled);

    const server = await listenForFetch(app);
    const port = server.address().port;
    const get = async (p) => {
        const res = await fetch(`http://127.0.0.1:${port}${p}`);
        return { status: res.status, body: await res.json() };
    };
    return { get, close: () => new Promise(r => server.close(r)) };
}

test('schema OK: /health 200 healthy, /ready 200 ready', async () => {
    const s = await mount({ driftResult: { status: 'ok', pending: [] } });
    try {
        const h = await s.get('/health');
        assert.equal(h.status, 200);
        assert.equal(h.body.status, 'healthy');
        assert.equal(h.body.schema, 'ok');

        const r = await s.get('/ready');
        assert.equal(r.status, 200);
        assert.equal(r.body.status, 'ready');
    } finally { await s.close(); }
});

test('DRIFT: /health MUST stay 200 — the platform health probe uses it', async () => {
    // A 503 here would make the platform health probe restart the app. Do not "improve"
    // /health by making drift a 503.
    const s = await mount({ driftResult: { status: 'drift', pending: ['20260717000001_add_deleted_at_to_questions'] } });
    try {
        const h = await s.get('/health');
        assert.equal(h.status, 200, '/health must not 503 on schema drift (platform health probe)');
        assert.equal(h.body.schema, 'drift');
        assert.deepEqual(h.body.pendingMigrations, ['20260717000001_add_deleted_at_to_questions']);
    } finally { await s.close(); }
});

test('DRIFT: /ready is the loud one — 503 and names the migration', async () => {
    const s = await mount({ driftResult: { status: 'drift', pending: ['20260717000001_add_deleted_at_to_questions'] } });
    try {
        const r = await s.get('/ready');
        assert.equal(r.status, 503, 'a drifted deploy must fail /ready');
        assert.equal(r.body.status, 'not-ready');
        assert.deepEqual(r.body.pendingMigrations, ['20260717000001_add_deleted_at_to_questions']);
    } finally { await s.close(); }
});

test('UNKNOWN: a check that could not run does NOT read as ready', async () => {
    // The #100 lesson. `unknown` must not be quietly treated as a pass.
    const s = await mount({ driftResult: { status: 'unknown', error: 'cannot read pgmigrations' } });
    try {
        const r = await s.get('/ready');
        assert.equal(r.status, 503);
        assert.equal(r.body.schema, 'unknown');
        assert.match(r.body.schemaError, /pgmigrations/);

        const h = await s.get('/health');
        assert.equal(h.status, 200);             // still probe-safe
        assert.equal(h.body.schema, 'unknown');  // but honest in the body
    } finally { await s.close(); }
});

test('/ready exposes the applied set on BOTH 200 and 503 — the CI gate reads it', async () => {
    // Issue #115. The gate must be able to read `applied` precisely when prod is
    // drifted, which is when /ready is 503-ing. Dropping it from the 503 branch would
    // make the gate fail closed forever on the one case it exists to report.
    for (const drift of [
        { status: 'ok', pending: [] },
        { status: 'drift', pending: ['20260717000001_add_deleted_at_to_questions'] },
    ]) {
        const s = await mount({ driftResult: drift, applied: ['20260224000000_initial_schema'] });
        try {
            const r = await s.get('/ready');
            assert.equal(r.status, drift.status === 'ok' ? 200 : 503);
            assert.deepEqual(r.body.applied, ['20260224000000_initial_schema'],
                `applied must be present on the ${r.status} path`);
        } finally { await s.close(); }
    }
});

test('database unreachable: both endpoints 503', async () => {
    const s = await mount({ driftResult: { status: 'ok', pending: [] }, poolThrows: 'ECONNREFUSED' });
    try {
        assert.equal((await s.get('/health')).status, 503);
        assert.equal((await s.get('/ready')).status, 503);
    } finally { await s.close(); }
});

// --- The question-generation kill switch, read back from the live route -------
//
// Why this lives here and not only in a unit test of isGenerationPaused(): the
// most likely way the pause ships INERT is not a broken parser, it is the
// variable never reaching the App Service (or reaching it under a mistyped key).
// Nothing else in the running app reports the resolved state, and "no generation
// happened" is indistinguishable in the logs from a question bank already at
// target. So /health carries it, and these pin that it is really mounted:
// delete the `generation` line from server.js and they go red.
//
// After a deploy, check the live readout with:
//   curl -s https://<api-host>/health   (the body carries "generation":"paused"|"running"|"stopped")

test('/health reports generation: paused when the switch is on', async () => {
    const s = await mount({ driftResult: { status: 'ok', pending: [] }, paused: true });
    try {
        const h = await s.get('/health');
        assert.equal(h.status, 200, 'the readout must never cost /health its 200');
        assert.equal(h.body.generation, 'paused');
    } finally { await s.close(); }
});

test('/health reports generation: running when it is off', async () => {
    const s = await mount({ driftResult: { status: 'ok', pending: [] }, paused: false });
    try {
        const h = await s.get('/health');
        assert.equal(h.body.generation, 'running');
    } finally { await s.close(); }
});

test('/health names a scheduled AI job that has stopped, and still answers 200', async () => {
    const s = await mount({ driftResult: { status: 'ok', pending: [] }, generation: 'stopped', review: 'stopped' });
    try {
        const h = await s.get('/health');
        assert.equal(h.status, 200, 'the host probes /health: a stopped job must not restart the app');
        assert.equal(h.body.generation, 'stopped');
        assert.equal(h.body.review, 'stopped');
    } finally { await s.close(); }
});

test('the generation readout is independent of schema drift', async () => {
    // Two unrelated signals in one body: a drifted app can still be generating,
    // and a paused app can still be schema-clean. Neither may mask the other.
    const s = await mount({ driftResult: { status: 'drift', pending: ['20260717000001_x'] }, paused: true });
    try {
        const h = await s.get('/health');
        assert.equal(h.status, 200);
        assert.equal(h.body.schema, 'drift');
        assert.equal(h.body.generation, 'paused');
    } finally { await s.close(); }
});

// --- The scheduled jobs' daily cap, read back from the live route -------------
//
// Same reason as the generation readout above: after the setting is applied, this
// is how to confirm it reached the running app and parsed as intended.
//   curl -s https://<api-host>/health   (the body carries "scheduledDailyCap": <n> | null)

test('/health reports scheduledDailyCap as a number when a cap is set', async () => {
    const s = await mount({ driftResult: { status: 'ok', pending: [] }, scheduledDailyCap: 1 });
    try {
        const h = await s.get('/health');
        assert.equal(h.status, 200, 'the readout must never cost /health its 200');
        assert.equal(h.body.scheduledDailyCap, 1);
    } finally { await s.close(); }
});

test('/health reports scheduledDailyCap: 0 when the cap stops the scheduled jobs', async () => {
    const s = await mount({ driftResult: { status: 'ok', pending: [] }, scheduledDailyCap: 0 });
    try {
        const h = await s.get('/health');
        assert.equal(h.status, 200);
        assert.equal(h.body.scheduledDailyCap, 0);
    } finally { await s.close(); }
});

test('/health reports scheduledDailyCap: null when no cap is set', async () => {
    const s = await mount({ driftResult: { status: 'ok', pending: [] }, scheduledDailyCap: null });
    try {
        const h = await s.get('/health');
        assert.equal(h.status, 200);
        assert.ok('scheduledDailyCap' in h.body, 'present even when there is no cap');
        assert.equal(h.body.scheduledDailyCap, null);
    } finally { await s.close(); }
});

test('the cap readout sits beside the pause readout, and neither hides the other', async () => {
    const s = await mount({ driftResult: { status: 'drift', pending: ['20260717000001_x'] }, paused: true, scheduledDailyCap: 1 });
    try {
        const h = await s.get('/health');
        assert.equal(h.status, 200);
        assert.equal(h.body.generation, 'paused');
        assert.equal(h.body.scheduledDailyCap, 1);
        assert.equal(h.body.schema, 'drift');
    } finally { await s.close(); }
});

// --- The paywall switch, read back from the live route ------------------------

for (const [paywall, expected] of [[true, 'on'], [false, 'off']]) {
    test(`/health reports paywall: ${expected}`, async () => {
        const s = await mount({ driftResult: { status: 'ok', pending: [] }, paywall });
        try {
            const h = await s.get('/health');
            assert.equal(h.status, 200, 'the readout must never cost /health its 200');
            assert.equal(h.body.paywall, expected);
        } finally { await s.close(); }
    });
}
