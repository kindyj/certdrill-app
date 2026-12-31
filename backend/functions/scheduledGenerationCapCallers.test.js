const { test } = require('node:test');
const assert = require('node:assert/strict');

// The four scheduled jobs under SCHEDULED_GENERATION_DAILY_CAP.
//
// generateQuestion is stubbed by poisoning require.cache BEFORE the jobs are
// required: each job binds it to a module-level const, so a stub installed later is
// never seen. The stub keeps the real function's contract that matters here — every
// scheduled call leaves one ai_usage row — by adding that row to the stateful fake
// pool, so the next job's count sees it. The real claim is tested against the real
// generateQuestion in scheduledGenerationCapChokepoint.test.js.

const { createAiUsagePool } = require('./aiUsageFakePool.testutil');

const generateQuestionPath = require.resolve('./generateQuestion');

let calls = [];
let stub = 'generate';          // or 'cap-filled': throw as the real one does when the last slot went elsewhere
require.cache[generateQuestionPath] = {
    id: generateQuestionPath,
    filename: generateQuestionPath,
    loaded: true,
    exports: async (pool, topicId, opts) => {
        if (stub === 'cap-filled') throw new ScheduledCapReachedError(1, 1);
        calls.push({ topicId, opts });
        pool.addUsage(opts.source);
        return [{ id: 99, question_text: 'stub question' }];
    },
};

// MUST come after the stub above.
const generateDeficitQuestion = require('./generateDeficitQuestion');
const generateNearCompleteQuestion = require('./generateNearCompleteQuestion');
const generateLowestCountQuestion = require('./generateLowestCountQuestion');
const { generateTodayQuestion } = require('../routes/dailyQuestion');
const { ScheduledCapReachedError } = require('./scheduledGenerationCount');
const { CAP_ENV } = require('./scheduledGenerationCap');
const { PAUSE_ENV } = require('./generationPause');

const JOBS = [
    { name: 'deficit-cron', fn: generateDeficitQuestion, source: 'cron_deficit' },
    { name: 'near-complete-cron', fn: generateNearCompleteQuestion, source: 'cron_near_complete' },
    { name: 'lowest-count-cron', fn: generateLowestCountQuestion, source: 'cron_lowest_count' },
    { name: 'daily-question-cron', fn: generateTodayQuestion, source: 'cron_daily' },
];

const NOW = '2026-12-19T12:00:00.000Z';
const EARLIER_TODAY = '2026-12-19T00:00:05.000Z';

// One row answers every candidate-topic query the four jobs make.
const TOPIC = { id: 7, name: 'Fixture Topic', deficit: 5, question_count: 3 };
const pool = (usage = [], now = NOW) => createAiUsagePool({ now, usage, other: () => [TOPIC] });

const run = async (fn, { cap, paused } = {}, p) => {
    const before = { cap: process.env[CAP_ENV], paused: process.env[PAUSE_ENV] };
    const set = (key, value) => (value === undefined ? delete process.env[key] : (process.env[key] = value));
    const logs = [];
    const originalLog = console.log;
    const originalWarn = console.warn;
    console.log = (...args) => logs.push(args.join(' '));
    console.warn = () => {};
    set(CAP_ENV, cap);
    set(PAUSE_ENV, paused);
    try {
        await fn(p);
    } finally {
        console.log = originalLog;
        console.warn = originalWarn;
        set(CAP_ENV, before.cap);
        set(PAUSE_ENV, before.paused);
    }
    return logs;
};

const reset = () => { calls = []; stub = 'generate'; };
const candidateQueries = (p) => p.log.filter((q) => /FROM topics/.test(q.text));
const countQueries = (p) => p.log.filter((q) => /FROM ai_usage/.test(q.text));

for (const { name, fn, source } of JOBS) {
    test(`${name}: no cap set — generates as before and makes no count query`, async () => {
        reset();
        const p = pool();
        await run(fn, { cap: undefined }, p);

        assert.equal(calls.length, 1);
        assert.equal(calls[0].opts.source, source);
        assert.equal(calls[0].opts.maxQuestions, TOPIC.deficit, 'asks for no more than the topic is short of');
        assert.deepEqual(countQueries(p), [], 'without a cap the job reads nothing new');
    });

    test(`${name}: cap 1, nothing made today — generates`, async () => {
        reset();
        const p = pool();
        await run(fn, { cap: '1' }, p);
        assert.equal(calls.length, 1);
    });

    test(`${name}: cap 1, one made today — skips: no generation, no candidate query, no usage row, one line`, async () => {
        reset();
        const p = pool([{ endpoint: 'cron_deficit', created_at: EARLIER_TODAY }]);
        const logs = await run(fn, { cap: '1' }, p);

        assert.deepEqual(calls, [], 'no call to generateQuestion, so no paid call');
        assert.deepEqual(candidateQueries(p), [], 'stops before looking for a topic');
        assert.equal(p.rows.length, 1, 'writes no usage row');
        assert.equal(logs.length, 1, 'exactly one log line');
        assert.match(logs[0], /cap is reached \(1 of 1 used today/);
        assert.match(logs[0], new RegExp(CAP_ENV), 'the line names the setting');
    });

    test(`${name}: a skipped tick leaves the latch clear — the next day's first tick generates`, async () => {
        reset();
        const p = pool([{ endpoint: 'cron_daily', created_at: EARLIER_TODAY }]);
        await run(fn, { cap: '1' }, p);
        assert.equal(calls.length, 0);

        p.now = new Date('2026-12-20T00:20:00.000Z');
        const logs = await run(fn, { cap: '1' }, p);
        assert.equal(calls.length, 1, 'yesterday\'s row no longer counts, and the latch is not left set');
        assert.ok(!logs.some((l) => /still in progress/.test(l)));
    });

    test(`${name}: cap 0 — skips with nothing made today`, async () => {
        reset();
        const p = pool();
        const logs = await run(fn, { cap: '0' }, p);
        assert.deepEqual(calls, []);
        assert.match(logs[0], /0 of 0 used today/);
    });

    test(`${name}: an unparseable cap is 0 — skips`, async () => {
        reset();
        const p = pool();
        await run(fn, { cap: 'lots' }, p);
        assert.deepEqual(calls, []);
    });

    test(`${name}: paused and capped — the pause answers first, with no query at all`, async () => {
        reset();
        const p = pool();
        const logs = await run(fn, { cap: '1', paused: 'true' }, p);

        assert.deepEqual(calls, []);
        assert.deepEqual(p.log, [], 'the pause is checked before the cap reads the database');
        assert.equal(logs.length, 1);
        assert.match(logs[0], new RegExp(PAUSE_ENV));
    });

    test(`${name}: cap set but paused off — the cap still applies`, async () => {
        reset();
        const p = pool([{ endpoint: 'cron_near_complete', created_at: EARLIER_TODAY }]);
        await run(fn, { cap: '1', paused: 'false' }, p);
        assert.deepEqual(calls, []);
    });

    test(`${name}: the last slot taken after the check — one skip line, no error, latch clear`, async () => {
        reset();
        stub = 'cap-filled';
        const p = pool();
        const logs = await run(fn, { cap: '1' }, p);    // must resolve, not reject
        assert.equal(logs.filter((l) => /cap is reached/.test(l)).length, 1);

        stub = 'generate';
        await run(fn, { cap: '1' }, pool());
        assert.equal(calls.length, 1, 'the next run is not blocked');
    });
}

test('cap 1: the four jobs in turn make one question between them', async () => {
    reset();
    const p = pool([], '2026-12-19T00:00:00.000Z');
    const skips = [];
    for (const { fn } of JOBS) {
        const logs = await run(fn, { cap: '1' }, p);
        skips.push(...logs.filter((l) => /cap is reached/.test(l)));
    }
    assert.equal(calls.length, 1);
    assert.equal(p.scheduledRows().length, 1);
    assert.equal(skips.length, 3);
});

test('cap 2: two of the four jobs generate', async () => {
    reset();
    const p = pool();
    for (const { fn } of JOBS) await run(fn, { cap: '2' }, p);
    assert.equal(calls.length, 2);
});
