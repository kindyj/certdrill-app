const { test } = require('node:test');
const assert = require('node:assert/strict');

// The choke point for SCHEDULED_GENERATION_DAILY_CAP: generateQuestion claims a slot
// for a scheduled call before doing any work, and refuses when the day's slots are
// used up.
//
// This file requires the REAL generateQuestion. The fake pool answers every topic
// lookup with no rows, so an admitted call stops at topic_not_found — after the
// claim, before any paid call — and an escaped call is caught, never billed.
//
// The pool is stateful (./aiUsageFakePool.testutil.js): assertions are on the
// ai_usage rows that exist afterwards, not on which statements were sent.

const { createAiUsagePool } = require('./aiUsageFakePool.testutil');
const { CAP_ENV } = require('./scheduledGenerationCap');
const { PAUSE_ENV } = require('./generationPause');
const generateQuestion = require('./generateQuestion');
const { ScheduledCapReachedError, capReachedText } = require('./scheduledGenerationCount');

const NOW = '2026-12-19T12:00:00.000Z';
const EARLIER_TODAY = '2026-12-19T00:00:05.000Z';

const withEnv = async ({ cap, paused }, fn) => {
    const before = { cap: process.env[CAP_ENV], paused: process.env[PAUSE_ENV] };
    const set = (key, value) => (value === undefined ? delete process.env[key] : (process.env[key] = value));
    set(CAP_ENV, cap);
    set(PAUSE_ENV, paused);
    try {
        return await fn();
    } finally {
        set(CAP_ENV, before.cap);
        set(PAUSE_ENV, before.paused);
    }
};

const isCapError = (cap, made) => (err) => {
    assert.equal(err.name, 'ScheduledCapReachedError');
    assert.equal(err.code, 'scheduled_cap_reached');
    assert.notEqual(err.message, 'too_similar', 'must not look like the sentinel the jobs retry on');
    assert.equal(err.cap, cap);
    assert.equal(err.made, made);
    return true;
};

const reachedTopicLookup = (pool) => pool.log.some((q) => /FROM topics/.test(q.text));
const indexOf = (pool, re) => pool.log.findIndex((q) => re.test(q.text));

test('no cap set: a scheduled call records usage as before (one row, written at the end)', async () => {
    const pool = createAiUsagePool({ now: NOW });
    await withEnv({ cap: undefined }, async () => {
        await assert.rejects(() => generateQuestion(pool, 1, { source: 'cron_deficit' }), /topic_not_found/);
    });
    await pool.idle();

    assert.equal(pool.connects, 0, 'no claim transaction without a cap');
    assert.equal(pool.scheduledRows().length, 1);
    assert.equal(pool.scheduledRows()[0].endpoint, 'cron_deficit');
    assert.equal(typeof pool.scheduledRows()[0].duration_ms, 'number');
    assert.ok(indexOf(pool, /FROM topics/) < indexOf(pool, /INSERT INTO ai_usage/), 'row written after the work, as before');
});

test('cap 1, nothing made today: admitted, and the slot is taken before any work', async () => {
    const pool = createAiUsagePool({ now: NOW });
    await withEnv({ cap: '1' }, async () => {
        await assert.rejects(() => generateQuestion(pool, 1, { source: 'cron_daily' }), /topic_not_found/);
    });
    await pool.idle();

    const rows = pool.scheduledRows();
    assert.equal(rows.length, 1, 'exactly one row: the claim, not a claim plus an end-of-call insert');
    assert.equal(rows[0].endpoint, 'cron_daily');
    assert.equal(typeof rows[0].duration_ms, 'number', 'the finally fills in the duration of the claimed row');
    assert.ok(indexOf(pool, /INSERT INTO ai_usage/) < indexOf(pool, /FROM topics/), 'claimed before the work starts');
    assert.deepEqual(pool.releases, [undefined], 'the claim client goes back to the pool');
});

test('cap 1, one made today: refused before any work, nothing written', async () => {
    const pool = createAiUsagePool({ now: NOW, usage: [{ endpoint: 'cron_lowest_count', created_at: EARLIER_TODAY }] });
    await withEnv({ cap: '1' }, async () => {
        await assert.rejects(() => generateQuestion(pool, 1, { source: 'cron_near_complete' }), isCapError(1, 1));
    });
    await pool.idle();

    assert.equal(pool.rows.length, 1, 'a refused call writes no usage row');
    assert.equal(reachedTopicLookup(pool), false, 'a refused call does no work');
    assert.equal(pool.log.filter((q) => /INSERT|UPDATE/.test(q.text)).length, 0);
    assert.deepEqual(pool.releases, [undefined]);
});

test('cap 0: refused with nothing made today', async () => {
    const pool = createAiUsagePool({ now: NOW });
    await withEnv({ cap: '0' }, async () => {
        await assert.rejects(() => generateQuestion(pool, 1, { source: 'cron_deficit' }), isCapError(0, 0));
    });
    await pool.idle();
    assert.equal(pool.rows.length, 0);
    assert.equal(reachedTopicLookup(pool), false);
});

test('an unparseable cap is 0: refused', async () => {
    const pool = createAiUsagePool({ now: NOW });
    const original = console.warn;
    console.warn = () => {};
    try {
        await withEnv({ cap: 'unlimited' }, async () => {
            await assert.rejects(() => generateQuestion(pool, 1, { source: 'cron_deficit' }), isCapError(0, 0));
        });
    } finally {
        console.warn = original;
    }
    assert.equal(pool.rows.length, 0);
});

test('the day is the UTC day: a call just before midnight UTC counts for the day before', async () => {
    const justAfterMidnight = '2026-12-19T00:00:00.000Z';

    const yesterday = createAiUsagePool({ now: justAfterMidnight, usage: [{ endpoint: 'cron_deficit', created_at: '2026-12-18T23:59:59.999Z' }] });
    await withEnv({ cap: '1' }, async () => {
        await assert.rejects(() => generateQuestion(yesterday, 1, { source: 'cron_daily' }), /topic_not_found/);
    });

    const today = createAiUsagePool({ now: justAfterMidnight, usage: [{ endpoint: 'cron_deficit', created_at: justAfterMidnight }] });
    await withEnv({ cap: '1' }, async () => {
        await assert.rejects(() => generateQuestion(today, 1, { source: 'cron_daily' }), isCapError(1, 1));
    });
});

test("a user's own generation today does not use the scheduled allowance", async () => {
    const pool = createAiUsagePool({
        now: NOW,
        usage: [{ endpoint: 'question_generation', user_id: 42, created_at: EARLIER_TODAY }],
    });
    await withEnv({ cap: '1' }, async () => {
        await assert.rejects(() => generateQuestion(pool, 1, { source: 'cron_deficit' }), /topic_not_found/);
    });
});

test('a call without a scheduled source (a user request) is not capped, even at 0', async () => {
    const pool = createAiUsagePool({ now: NOW });
    await withEnv({ cap: '0' }, async () => {
        await assert.rejects(() => generateQuestion(pool, 1), /topic_not_found/);
    });
    await pool.idle();
    assert.equal(pool.connects, 0, 'no claim for a user request');
    assert.equal(pool.rows.length, 0, 'and no row from generateQuestion (checkQuota records user usage)');
});

test('two scheduled calls at once with one slot: exactly one is admitted', async () => {
    // The daily job and the deficit job both fire at 00:00 UTC.
    const pool = createAiUsagePool({ now: '2026-12-19T00:00:00.000Z' });
    const results = await withEnv({ cap: '1' }, () => Promise.allSettled([
        generateQuestion(pool, 1, { source: 'cron_daily' }),
        generateQuestion(pool, 2, { source: 'cron_deficit' }),
    ]));
    await pool.idle();

    const reasons = results.map((r) => r.reason?.message).sort();
    assert.deepEqual(reasons, ['scheduled_cap_reached', 'topic_not_found']);
    assert.equal(pool.scheduledRows().length, 1);
});

test('five scheduled calls at once with a cap of 2: exactly two are admitted', async () => {
    const pool = createAiUsagePool({ now: NOW });
    const sources = ['cron_daily', 'cron_deficit', 'cron_near_complete', 'cron_lowest_count', 'cron_deficit'];
    const results = await withEnv({ cap: '2' }, () => Promise.allSettled(
        sources.map((source, i) => generateQuestion(pool, i + 1, { source }))
    ));
    await pool.idle();

    const admitted = results.filter((r) => r.reason?.message === 'topic_not_found').length;
    assert.equal(admitted, 2);
    assert.equal(pool.scheduledRows().length, 2);
    assert.equal(pool.releases.filter((e) => e !== undefined).length, 0);
});

test('paused and capped: the pause answers first — no claim, no queries', async () => {
    const pool = createAiUsagePool({ now: NOW });
    await withEnv({ cap: '1', paused: 'true' }, async () => {
        await assert.rejects(() => generateQuestion(pool, 1, { source: 'cron_deficit' }), (err) => err.name === 'GenerationPausedError');
    });
    await pool.idle();
    assert.equal(pool.connects, 0);
    assert.deepEqual(pool.log, []);
});

test('a database error during the claim stops the call and discards the connection', async () => {
    const pool = createAiUsagePool({ now: NOW, failOn: /^SELECT COUNT/ });
    await withEnv({ cap: '1' }, async () => {
        await assert.rejects(() => generateQuestion(pool, 1, { source: 'cron_deficit' }), /induced failure/);
    });
    await pool.idle();
    assert.equal(pool.rows.length, 0);
    assert.equal(reachedTopicLookup(pool), false, 'no work without a claim');
    assert.equal(pool.releases.length, 1);
    assert.match(String(pool.releases[0]?.message), /induced failure/, 'released with the error, so the connection is dropped');
});

test("a scheduled call by a user's row is not counted: only rows with no user_id are", async () => {
    const pool = createAiUsagePool({ now: NOW });
    pool.addUsage('cron_deficit', { user_id: 'someone' });
    await withEnv({ cap: '1' }, async () => {
        await generateQuestion(pool, 1, { source: 'cron_deficit' }).catch(() => {});
    });
    await pool.idle();
    assert.equal(pool.rows.filter((r) => r.user_id === null).length, 1, 'the claim was admitted');
});

test('a claim that cannot get the lock in time is a skipped tick: nothing written, connection kept', async () => {
    const pool = createAiUsagePool({ now: NOW, lockBusy: true });
    await withEnv({ cap: '1' }, async () => {
        await assert.rejects(
            () => generateQuestion(pool, 1, { source: 'cron_deficit' }),
            (err) => {
                assert.equal(err.name, 'ScheduledSlotBusyError');
                assert.ok(err instanceof ScheduledCapReachedError, 'every job already skips on this class');
                assert.equal(err.code, 'scheduled_slot_busy');
                assert.match(capReachedText(err), /lock wait timed out/);
                return true;
            },
        );
    });
    await pool.idle();
    assert.equal(pool.rows.length, 0);
    assert.equal(reachedTopicLookup(pool), false, 'no work without a claim');
    assert.deepEqual(pool.releases, [undefined], 'released healthy, not discarded');
    assert.ok(indexOf(pool, /^ROLLBACK$/) > indexOf(pool, /lock_timeout/), 'the transaction was rolled back');
});

test('the lock timeout is set after BEGIN and before the lock is taken', async () => {
    const pool = createAiUsagePool({ now: NOW });
    await withEnv({ cap: '1' }, async () => {
        await generateQuestion(pool, 1, { source: 'cron_deficit' }).catch(() => {});
    });
    const begin = indexOf(pool, /^BEGIN$/);
    const timeout = indexOf(pool, /lock_timeout/);
    const lock = indexOf(pool, /pg_advisory_xact_lock/);
    assert.ok(begin >= 0 && begin < timeout && timeout < lock);
});

test('an error event on the checked-out client during a claim is handled, and the listener is gone afterwards', async () => {
    const pool = createAiUsagePool({ now: NOW });
    await withEnv({ cap: '1' }, async () => {
        const call = generateQuestion(pool, 1, { source: 'cron_deficit' }).catch(() => {});
        while (!pool.log.some((q) => q.text === 'BEGIN')) await new Promise((resolve) => setImmediate(resolve));
        const client = pool.clients[0];
        assert.equal(client.listenerCount('error'), 1, 'a listener is attached while the client is held');
        // The event is handled: emitting it does not throw.
        assert.doesNotThrow(() => client.emit('error', new Error('connection terminated')));
        await call;
        assert.equal(client.listenerCount('error'), 0, 'removed before the client goes back to the pool');
    });
});

test('the error listener is removed on the failure path too', async () => {
    const pool = createAiUsagePool({ now: NOW, failOn: /^SELECT COUNT/ });
    await withEnv({ cap: '1' }, async () => {
        await generateQuestion(pool, 1, { source: 'cron_deficit' }).catch(() => {});
    });
    assert.equal(pool.clients[0].listenerCount('error'), 0);
});

test('a lock-wait timeout is logged as a warning, a reached cap as info', () => {
    const { logScheduledSkip, ScheduledSlotBusyError } = require('./scheduledGenerationCount');
    const calls = [];
    const saved = { log: console.log, warn: console.warn };
    console.log = (...a) => calls.push(['log', a.join(' ')]);
    console.warn = (...a) => calls.push(['warn', a.join(' ')]);
    try {
        logScheduledSkip('t', new ScheduledSlotBusyError(1));
        logScheduledSkip('t', new ScheduledCapReachedError(1, 1));
    } finally {
        console.log = saved.log;
        console.warn = saved.warn;
    }
    assert.deepEqual(calls.map((c) => c[0]), ['warn', 'log']);
    assert.match(calls[0][1], /lock wait timed out/);
});
