const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

// GET /api/me's `plan` field. Its SQL runs against PostgreSQL in stripeWebhook.db.test.js;
// these check the response around it with a pool that answers each query by its text.

const me = require('./me');
const { PAUSE_ENV } = require('../functions/generationPause');
const { PAYWALL_ENV } = require('../functions/paywallSwitch');
const { captureConsole } = require('./stripeWebhook.testutil');

// The message a failing query rejects with. No log line may repeat it.
const FAILURE_MESSAGE = 'query failed: detail that must not be logged';

// A query whose text matches `failing` rejects, as a missing table or a dropped
// connection would.
const pool = (subscribed, failing = null) => ({
    queries: [],
    async query(text, params) {
        this.queries.push({ text, params });
        if (failing && failing.test(text)) throw new Error(FAILURE_MESSAGE);
        if (/INSERT INTO users/i.test(text)) return { rows: [{ id: 42 }] };
        if (/EXISTS[^;]*FROM user_roles/i.test(text)) return { rows: [{ unlimited: false }] };
        if (/FROM daily_question_serves/i.test(text)) return { rows: [{ served_ids: [7, 8], resets_at: new Date() }] };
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
    assert.deepEqual(Object.keys(res.body).sort(), ['generationPaused', 'paywall', 'plan', 'roles', 'timeZone']);
    assert.equal(res.body.plan, 'free', 'an admin role does not make the plan subscribed');
    assert.deepEqual(res.body.roles, ['admin']);
    assert.equal(res.body.timeZone, 'Europe/Paris');
});

async function withSwitchOn(name, fn) {
    const before = process.env[name];
    process.env[name] = 'true';
    try {
        return await fn();
    } finally {
        if (before === undefined) delete process.env[name];
        else process.env[name] = before;
    }
}

test('GET /api/me still answers with roles and plan null when only the plan lookup fails', async () => {
    let res;
    const lines = await captureConsole(() => withSwitchOn(PAUSE_ENV, async () => {
        res = await getMe(pool(true, /FROM stripe_subscriptions/i));
    }));
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { roles: ['admin'], generationPaused: true, timeZone: 'Europe/Paris', plan: null, paywall: { enabled: false } });
    assert.deepEqual(lines, ['[me] plan lookup failed; answering plan: null'], 'one fixed line, without the error');
});

// The paywall field's figures are tested against PostgreSQL in freeQuestionLimit.db.test.js.
test('GET /api/me answers paywall { enabled: false } while the switch is off, without its lookup', async () => {
    const p = pool(false);
    const res = await getMe(p);
    assert.deepEqual(res.body.paywall, { enabled: false });
    assert.ok(!p.queries.some((q) => /daily_question_serves/.test(q.text)));
});

test('GET /api/me still answers with the rest and paywall null when only the paywall lookup fails', async () => {
    let res;
    const lines = await captureConsole(() => withSwitchOn(PAYWALL_ENV, async () => {
        res = await getMe(pool(true, /FROM daily_question_serves/i));
    }));
    assert.equal(res.status, 200);
    assert.equal(res.body.paywall, null);
    assert.deepEqual([res.body.roles, res.body.timeZone, res.body.plan], [['admin'], 'Europe/Paris', 'subscribed']);
    assert.deepEqual(lines, ['[me] paywall lookup failed; answering paywall: null'], 'one fixed line, without the error');
});

for (const [read, failing] of [['roles', /FROM user_roles/i], ['user', /SELECT time_zone FROM users/i]]) {
    test(`GET /api/me answers 500 when the ${read} read fails, whatever the plan lookup does`, async () => {
        let res;
        await captureConsole(async () => { res = await getMe(pool(true, failing)); });
        assert.equal(res.status, 500);
        assert.deepEqual(res.body, { error: 'Failed to fetch roles.' });
    });
}
