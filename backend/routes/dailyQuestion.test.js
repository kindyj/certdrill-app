const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { setupDailyQuestion } = require('./dailyQuestion');
const { listenForFetch } = require('../functions/listenForFetch.testutil');

// The order in which overlapping requests of GET /api/daily-question finish. The
// pool here holds each answer until the test releases it, so the order is fixed
// by the test. What the queries themselves select is covered against PostgreSQL
// in dailyQuestion.db.test.js.

const TODAY = '2026-03-10', TOMORROW = '2026-03-11';
const options = { timeout: 30_000 };

// Runs `fn` against the real route.
//   ranked     for each date, the live question ids in ranked order
//   withdrawn  ids a re-read no longer finds
//   held       the queries waiting for release() while `pool.holding` is set;
//              each answers with what the bank held when it was asked
async function withApp(t, fn) {
    const ranked = { [TODAY]: [1, 2, 3], [TOMORROW]: [2, 3, 1] };
    const withdrawn = new Set();
    const row = (id) => ({ id, options: '["A","B"]', incorrect_explanations: '{}' });
    const pool = {
        holding: false,
        held: [],
        rankings: 0,
        query(text, [param]) {
            const ranking = /ORDER BY/i.test(text);
            if (ranking) pool.rankings += 1;
            const id = ranking ? ranked[param].find((i) => !withdrawn.has(i)) : param;
            const rows = id === undefined || withdrawn.has(id) ? [] : [row(id)];
            if (!pool.holding) return Promise.resolve({ rows });
            return new Promise((resolve) => pool.held.push({ param, release: () => resolve({ rows }) }));
        },
    };

    t.mock.timers.enable({ apis: ['Date'] });
    const app = express();
    setupDailyQuestion(app, pool);
    const server = await listenForFetch(app, '127.0.0.1');
    const url = `http://127.0.0.1:${server.address().port}/api/daily-question`;

    // The clock is read when the request arrives, so wait for its query before
    // moving the clock again.
    const get = async (date, time = '12:00:00.000') => {
        t.mock.timers.setTime(Date.parse(`${date}T${time}Z`));
        const res = await fetch(url);
        assert.equal(res.status, 200);
        return (await res.json())?.id ?? null;
    };
    // performance.now(), because the Date mock stops Date.now().
    const waitForHeld = async (count) => {
        const deadline = performance.now() + 10_000;
        while (pool.held.length < count) {
            if (performance.now() > deadline) throw new Error(`waitForHeld: ${pool.held.length} of ${count} queries`);
            await new Promise((resolve) => setImmediate(resolve));
        }
    };

    try {
        await fn({ ranked, withdrawn, pool, get, waitForHeld });
    } finally {
        pool.holding = false;
        for (const held of pool.held) held.release();
        await new Promise((resolve) => server.close(resolve));
    }
}

test('daily question: a ranking for the previous date that finishes last leaves the new date\'s pick in place', options, (t) => withApp(t, async ({ ranked, pool, get, waitForHeld }) => {
    pool.holding = true;
    const late = get(TODAY, '23:59:59.990');
    await waitForHeld(1);
    const early = get(TOMORROW, '00:00:00.010');
    await waitForHeld(2);

    pool.held[1].release();
    assert.equal(await early, 2);
    pool.held[0].release();
    assert.equal(await late, 1, 'the earlier request is answered for its own date');

    pool.holding = false;
    ranked[TOMORROW].unshift(4); // added during the day, ranking first
    assert.equal(await get(TOMORROW), 2);
    assert.equal(pool.rankings, 2);
}));

test('daily question: a re-read that misses after the bank was ranked again serves the new pick', options, (t) => withApp(t, async ({ ranked, withdrawn, pool, get, waitForHeld }) => {
    assert.equal(await get(TODAY), 1);
    withdrawn.add(1);

    pool.holding = true;
    const slow = get(TODAY);
    await waitForHeld(1);
    pool.holding = false;
    assert.equal(await get(TODAY), 2, 'another request ranks again meanwhile');

    ranked[TODAY].unshift(4); // added during the day, ranking first
    pool.held[0].release();
    assert.equal(await slow, 2);
    assert.equal(await get(TODAY), 2);
    assert.equal(pool.rankings, 2);
}));

test('daily question: when the new pick has been withdrawn too, a late miss ranks again', options, (t) => withApp(t, async ({ withdrawn, pool, get, waitForHeld }) => {
    assert.equal(await get(TODAY), 1);
    withdrawn.add(1);

    pool.holding = true;
    const slow = get(TODAY);
    await waitForHeld(1);
    pool.holding = false;
    assert.equal(await get(TODAY), 2);

    withdrawn.add(2);
    pool.held[0].release();
    assert.equal(await slow, 3);
    assert.equal(await get(TODAY), 3);
    assert.equal(pool.rankings, 3);
}));

test('daily question: a miss that returns after the next date has a pick is answered for its own date', options, (t) => withApp(t, async ({ ranked, withdrawn, pool, get, waitForHeld }) => {
    assert.equal(await get(TODAY), 1);
    withdrawn.add(1);

    pool.holding = true;
    const late = get(TODAY, '23:59:59.990');
    await waitForHeld(1);
    pool.holding = false;
    assert.equal(await get(TOMORROW, '00:00:00.010'), 2);

    ranked[TODAY] = [1, 3, 2]; // so the two dates give different answers
    pool.held[0].release();
    assert.equal(await late, 3);
    ranked[TOMORROW].unshift(4);
    assert.equal(await get(TOMORROW), 2);
}));

test('daily question: a re-read that found the question answers with it, though the bank was ranked again meanwhile', options, (t) => withApp(t, async ({ withdrawn, pool, get, waitForHeld }) => {
    assert.equal(await get(TODAY), 1);

    pool.holding = true;
    const slow = get(TODAY);
    await waitForHeld(1);
    pool.holding = false;
    withdrawn.add(1);
    assert.equal(await get(TODAY), 2);

    pool.held[0].release();
    assert.equal(await slow, 1);
}));
