const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

// GET /api/me's `plan` field. Its SQL runs against PostgreSQL in stripeWebhook.db.test.js;
// these check the response around it with a pool that answers each query by its text.

const me = require('./me');

const pool = (subscribed) => ({
    queries: [],
    async query(text, params) {
        this.queries.push({ text, params });
        if (/INSERT INTO users/i.test(text)) return { rows: [{ id: 42 }] };
        if (/FROM user_roles/i.test(text)) return { rows: [{ role: 'admin' }] };
        if (/SELECT time_zone FROM users/i.test(text)) return { rows: [{ time_zone: 'Europe/Paris' }] };
        if (/FROM stripe_subscriptions/i.test(text)) return { rows: [{ subscribed }] };
        throw new Error(`unexpected query: ${text}`);
    },
});

async function getMe(fakePool) {
    const app = express();
    app.use('/api', (req, _res, next) => { req.auth = { oid: 'oid-1' }; next(); });
    app.use('/api', me(fakePool));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
        return await new Promise((resolve, reject) => {
            http.get({ host: '127.0.0.1', port: server.address().port, path: '/api/me' }, (res) => {
                let text = '';
                res.on('data', (chunk) => { text += chunk; });
                res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
            }).on('error', reject);
        });
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
}

test('GET /api/me reports plan "subscribed" for a subscribed user', async () => {
    const p = pool(true);
    const res = await getMe(p);
    assert.equal(res.status, 200);
    assert.equal(res.body.plan, 'subscribed');
    const subscriptionQuery = p.queries.find((q) => /FROM stripe_subscriptions/i.test(q.text));
    assert.equal(subscriptionQuery.params[0], 42, 'asked about the caller');
});

test('GET /api/me reports plan "free" otherwise, and keeps its other fields', async () => {
    const res = await getMe(pool(false));
    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(res.body).sort(), ['generationPaused', 'plan', 'roles', 'timeZone']);
    assert.equal(res.body.plan, 'free', 'an admin role does not make the plan subscribed');
    assert.deepEqual(res.body.roles, ['admin']);
    assert.equal(res.body.timeZone, 'Europe/Paris');
});
