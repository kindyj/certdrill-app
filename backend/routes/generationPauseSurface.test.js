const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { listenForFetch } = require('../functions/listenForFetch.testutil');

// The pause state has to reach the UI, or the UI keeps offering buttons that
// cannot work — including "Replace", which deletes the current question before
// asking for a new one. GET /api/me carries it to the signed-in UI (RolesContext,
// every Study page load).

const me = require('./me');
const { PAUSE_ENV } = require('../functions/generationPause');

const fakePool = () => ({
    query: async (text) => {
        if (/INSERT INTO users/i.test(text)) return { rows: [{ id: 42 }] };
        if (/FROM user_roles/i.test(text)) return { rows: [{ role: 'admin' }] };
        // resolveUser has just upserted the caller, so their users row always exists.
        if (/SELECT time_zone FROM users/i.test(text)) return { rows: [{ time_zone: null }] };
        // isSubscribed's SELECT EXISTS always returns one row.
        if (/FROM stripe_subscriptions/i.test(text)) return { rows: [{ subscribed: false }] };
        return { rows: [] };
    },
});

const startServer = async () => {
    const app = express();
    const pool = fakePool();
    app.use('/api', (req, _res, next) => { req.auth = { oid: 'oid-1' }; next(); });
    app.use('/api', me(pool));
    const server = await listenForFetch(app);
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
