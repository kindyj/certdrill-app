const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

// The pause state has to reach the UI, or the UI keeps offering buttons that
// cannot work — including "Replace", which deletes the current question before
// asking for a new one.
//
// Two carriers, because there are two audiences:
//   GET /api/me            -> authenticated UI (RolesContext, every Study page load)
//   GET /api/daily-question -> the PUBLIC homepage, which otherwise keeps printing
//                              "New question generated every day" while nothing is.

const me = require('./me');
const { setupDailyQuestion } = require('./dailyQuestion');
const { PAUSE_ENV } = require('../functions/generationPause');

const QUESTION_ROW = {
    id: 1,
    question_text: 'What is a CIDR block?',
    options: '["A","B"]',
    correct_answer: 'A',
    explanation: 'x',
    difficulty: 'easy',
    importance: 'high',
    incorrect_explanations: '{}',
    docs_url: null,
    topic_name: 'Networking',
    group_name: 'Fundamentals',
    domain_name: 'Cloud',
};

const fakePool = () => ({
    query: async (text) => {
        if (/INSERT INTO users/i.test(text)) return { rows: [{ id: 42 }] };
        if (/FROM user_roles/i.test(text)) return { rows: [{ role: 'admin' }] };
        return { rows: [QUESTION_ROW] };
    },
});

const startServer = async () => {
    const app = express();
    const pool = fakePool();
    setupDailyQuestion(app, pool);                                    // public, pre-auth
    app.use('/api', (req, _res, next) => { req.auth = { oid: 'oid-1' }; next(); });
    app.use('/api', me(pool));
    const server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    const port = server.address().port;
    return {
        get: async (path) => {
            const res = await fetch(`http://127.0.0.1:${port}${path}`);
            return { status: res.status, body: await res.json() };
        },
        close: () => new Promise((resolve) => server.close(resolve)),
    };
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

test('GET /api/me carries generationPaused: true while paused', async () => {
    const s = await startServer();
    try {
        await withPause('true', async () => {
            const r = await s.get('/api/me');
            assert.equal(r.status, 200);
            assert.equal(r.body.generationPaused, true);
            assert.deepEqual(r.body.roles, ['admin'], 'roles must keep working alongside it');
        });
    } finally { await s.close(); }
});

test('GET /api/me carries generationPaused: false when running', async () => {
    const s = await startServer();
    try {
        await withPause(undefined, async () => {
            const r = await s.get('/api/me');
            assert.equal(r.body.generationPaused, false);
        });
    } finally { await s.close(); }
});

test('GET /api/daily-question tells the public homepage the truth', async () => {
    const s = await startServer();
    try {
        await withPause('true', async () => {
            const r = await s.get('/api/daily-question');
            assert.equal(r.status, 200);
            assert.equal(r.body.generation_paused, true);
            assert.equal(r.body.question_text, QUESTION_ROW.question_text,
                'the question itself must still be served — the bank is unaffected');
        });
        await withPause(undefined, async () => {
            const r = await s.get('/api/daily-question');
            assert.equal(r.body.generation_paused, false);
        });
    } finally { await s.close(); }
});

test('GET /api/daily-question reports no daily generation while the scheduled cap is 0, or unparseable', async () => {
    const s = await startServer();
    const CAP = 'SCHEDULED_GENERATION_DAILY_CAP';
    const before = process.env[CAP];
    try {
        await withPause(undefined, async () => {
            for (const [value, expected] of [['0', true], ['not-a-number', true], ['1', false], [undefined, false]]) {
                if (value === undefined) delete process.env[CAP]; else process.env[CAP] = value;
                const r = await s.get('/api/daily-question');
                assert.equal(r.body.generation_paused, expected, `cap ${value}`);
            }
        });
    } finally {
        if (before === undefined) delete process.env[CAP]; else process.env[CAP] = before;
        await s.close();
    }
});
