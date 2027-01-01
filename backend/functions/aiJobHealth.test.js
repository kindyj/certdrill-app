const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const { createAiJobHealth } = require('./aiJobHealth');
const aiHealth = require('../routes/aiHealth');
const { PAUSE_ENV } = require('./generationPause');
const { CAP_ENV } = require('./scheduledGenerationCap');
const { listenForFetch } = require('./listenForFetch.testutil');

const saved = { [PAUSE_ENV]: process.env[PAUSE_ENV], [CAP_ENV]: process.env[CAP_ENV] };
beforeEach(() => { delete process.env[PAUSE_ENV]; delete process.env[CAP_ENV]; });
after(() => { for (const [k, v] of Object.entries(saved)) if (v !== undefined) process.env[k] = v; });

const AT = new Date('2026-12-30T00:01:00Z');
const row = (generation_ok, review_ok) => ({ last_stored: AT, generation_ok, last_reviewed: AT, review_ok });
const poolOf = (answer) => {
    const pool = { queries: 0, query: async () => { pool.queries++; if (answer instanceof Error) throw answer; return { rows: [answer] }; } };
    return pool;
};
const quietly = async (fn) => {
    const { error } = console;
    console.error = () => {};
    try { return await fn(); } finally { console.error = error; }
};

async function get(read) {
    const app = express();
    aiHealth(app, read);
    const server = await listenForFetch(app, '127.0.0.1');
    try {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/health/ai`);
        return { status: res.status, body: await res.json() };
    } finally { server.close(); }
}

for (const [generation_ok, review_ok, status] of [[true, true, 200], [false, true, 503], [true, false, 503]]) {
    test(`generation ok ${generation_ok}, review ok ${review_ok}: ${status}`, async () => {
        const res = await get(createAiJobHealth(poolOf(row(generation_ok, review_ok))));
        assert.equal(res.status, status);
        assert.equal(res.body.generation, generation_ok ? 'running' : 'stopped');
        assert.equal(res.body.review, review_ok ? 'running' : 'stopped');
        assert.equal(res.body.lastStored, AT.toISOString());
    });
}

test('a pause, or a daily cap of 0, is not a stopped generator', async () => {
    const read = createAiJobHealth(poolOf(row(false, true)));
    process.env[PAUSE_ENV] = 'true';
    assert.deepEqual([(await get(read)).status, (await read()).generation], [200, 'paused']);
    delete process.env[PAUSE_ENV];
    process.env[CAP_ENV] = '0';
    assert.deepEqual([(await get(read)).status, (await read()).generation], [200, 'off']);
});

test('a reading that failed is unknown and a 503, and the next request reads again', async () => {
    const pool = poolOf(new Error('no database'));
    const read = createAiJobHealth(pool);
    await quietly(async () => {
        const res = await get(read);
        assert.equal(res.status, 503);
        assert.deepEqual([res.body.generation, res.body.review], ['unknown', 'unknown']);
        await read();
    });
    assert.equal(pool.queries, 2);
});

test('a reading is reused for a minute', async () => {
    let now = 0;
    const pool = poolOf(row(true, true));
    const read = createAiJobHealth(pool, { clock: () => now });
    await Promise.all([read(), read()]);
    now = 59_999;
    await read();
    assert.equal(pool.queries, 1);
    now = 60_000;
    await read();
    assert.equal(pool.queries, 2);
});

test('server.js mounts the route on its own reader, before the auth middleware', () => {
    const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    const mounted = server.indexOf("require('./routes/aiHealth')(app, readAiJobHealth)");
    assert.notEqual(mounted, -1);
    assert.ok(mounted < server.indexOf("app.use('/api', auth)"));
});
