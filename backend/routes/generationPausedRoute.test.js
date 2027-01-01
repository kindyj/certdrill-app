const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { listenForFetch } = require('../functions/listenForFetch.testutil');

// GET /api/questions/chatgpt/generate/:topicId while the pause switch is on.
//
// Two claims are pinned here, and the second is the one worth the harness:
//   1. It answers 503 with a machine-readable `code`, so StudyPage.js can show
//      the real reason instead of "Failed to generate question. Please try again."
//   2. A paused click costs the user NOTHING from their 10/day question_generation
//      quota. checkQuota writes its ai_usage row at admission and removes it when
//      the response finishes with 400 or more before any paid call started, so a
//      503 must leave no row — asserted against the REAL checkQuota
//      middleware in the same order server.js:242 mounts it, not against a
//      re-description of it.
//
// generateQuestion is stubbed via require.cache BEFORE ./newQuestion is required
// (module-level const binding), which is also what makes "the handler never ran"
// observable rather than assumed.

const generateQuestionPath = require.resolve('../functions/generateQuestion');

let calls = [];
require.cache[generateQuestionPath] = {
    id: generateQuestionPath,
    filename: generateQuestionPath,
    loaded: true,
    exports: async (pool, topicId, opts) => {
        calls.push({ topicId, opts });
        return [{ id: 5, question_text: 'stub question', correct_answer: 'stub answer' }];
    },
};

// MUST come after the stub.
const newQuestion = require('./newQuestion');
const aiLogger = require('../middleware/aiLogger');
const checkQuota = require('../middleware/checkQuota');
const { quotaConnect } = require('../middleware/quotaClient.testutil');
const { PAUSE_ENV, PAUSED_MESSAGE } = require('../functions/generationPause');
const { CAP_ENV } = require('../functions/scheduledGenerationCap');
const { SCHEDULED_SOURCES } = require('../functions/scheduledGenerationCount');

// Holds the ai_usage rows checkQuota writes (at admission) and removes (on a free
// error answer), so the assertions are on the rows that remain, not on which
// statements ran.
const fakePool = () => {
    const usage = [];
    let nextId = 1;
    const pool = {
        usageRows: () => usage,
        query: async (text, params) => {
            if (/INSERT INTO users/i.test(text)) return { rows: [{ id: 42 }] };
            if (/FROM user_roles/i.test(text)) return { rows: [] };            // not an admin
            if (/COUNT\(\*\) FROM ai_usage/i.test(text)) return { rows: [{ count: String(usage.length) }] };
            if (/INSERT INTO ai_usage/i.test(text)) {
                const row = { id: nextId++, endpoint: params[1] };
                usage.push(row);
                // Like PostgreSQL: an INSERT returns rows only with a RETURNING clause.
                return { rows: /RETURNING id\s*$/i.test(text) ? [{ id: row.id }] : [] };
            }
            if (/DELETE FROM ai_usage WHERE id = \$1/i.test(text)) {
                const i = usage.findIndex((u) => u.id === params[0]);
                if (i !== -1) usage.splice(i, 1);
                return { rows: [] };
            }
            if (/UPDATE ai_usage SET duration_ms/i.test(text)) return { rows: [] };
            return { rows: [] };
        },
    };
    pool.connect = quotaConnect(pool.query);
    return pool;
};

// Mirrors server.js:239-242 + :279 — auth, then the AI middleware chain on the
// /api/questions/chatgpt prefix, then the route.
const startServer = async (pool) => {
    const app = express();
    app.use('/api', (req, _res, next) => { req.auth = { oid: 'oid-under-test', sub: 'sub' }; next(); });
    app.use('/api/questions/chatgpt', aiLogger, checkQuota(pool, 'question_generation', 10));
    newQuestion(app, pool);
    const server = await listenForFetch(app);
    return { server, port: server.address().port };
};

const withPause = async (value, fn) => {
    const before = process.env[PAUSE_ENV];
    if (value === undefined) delete process.env[PAUSE_ENV];
    else process.env[PAUSE_ENV] = value;
    try {
        return await fn();
    } finally {
        if (before === undefined) delete process.env[PAUSE_ENV];
        else process.env[PAUSE_ENV] = before;
    }
};

// checkQuota settles its ai_usage row (DELETE or UPDATE) from a res 'finish'
// listener, after the client has the body. Drain the loop before asserting on it.
const settle = () => new Promise((resolve) => setImmediate(() => setImmediate(resolve)));

test('paused: 503, explicit code, handler never runs, quota untouched', async () => {
    calls = [];
    const pool = fakePool();
    const { server, port } = await startServer(pool);
    try {
        await withPause('true', async () => {
            const res = await fetch(`http://127.0.0.1:${port}/api/questions/chatgpt/generate/7`);
            assert.equal(res.status, 503);
            const body = await res.json();
            assert.equal(body.code, 'generation_paused');
            assert.equal(body.error, PAUSED_MESSAGE);
            await settle();
        });
        assert.deepEqual(calls, [], 'generateQuestion must not be called while paused');
        assert.deepEqual(pool.usageRows(), [], 'a paused click must not spend the daily quota');
    } finally {
        server.close();
    }
});

test('not paused: 200, handler runs, and the quota IS spent', async () => {
    // The negative half. Without it, "no ai_usage row" could pass because this
    // harness can never observe one — which is the counterfeit-verification
    // failure mode this repo keeps hitting.
    calls = [];
    const pool = fakePool();
    const { server, port } = await startServer(pool);
    try {
        await withPause(undefined, async () => {
            const res = await fetch(`http://127.0.0.1:${port}/api/questions/chatgpt/generate/7`);
            assert.equal(res.status, 200);
            const text = await res.text();
            assert.deepEqual(JSON.parse(text), { success: true });
            assert.doesNotMatch(text, /stub/, 'the answer carries nothing of the question');
            await settle();
        });
        assert.equal(calls.length, 1);
        assert.equal(pool.usageRows().length, 1, 'a real generation still records usage');
    } finally {
        server.close();
    }
});

test('the scheduled daily cap does not apply here: cap 0 still generates for the user', async () => {
    // A user's Generate request is bounded by its limiter and checkQuota. The route
    // must not check the cap, and must not pass a scheduled source, which is what
    // generateQuestion's own cap check keys on.
    calls = [];
    const pool = fakePool();
    const { server, port } = await startServer(pool);
    const before = process.env[CAP_ENV];
    process.env[CAP_ENV] = '0';
    try {
        await withPause(undefined, async () => {
            const res = await fetch(`http://127.0.0.1:${port}/api/questions/chatgpt/generate/7`);
            assert.equal(res.status, 200);
            assert.deepEqual(await res.json(), { success: true });
            await settle();
        });
        assert.equal(calls.length, 1);
        assert.ok(!SCHEDULED_SOURCES.includes(calls[0].opts?.source), 'a user request is not a scheduled call');
    } finally {
        if (before === undefined) delete process.env[CAP_ENV];
        else process.env[CAP_ENV] = before;
        server.close();
    }
});

test('paused body renders as something a user can act on', async () => {
    // StudyPage.js alerts data.error verbatim. An empty or code-only body would
    // surface as "undefined" in a browser alert.
    assert.ok(PAUSED_MESSAGE.length > 20);
    assert.doesNotMatch(PAUSED_MESSAGE, /undefined|null|\bERR\b/);
});
