const { test } = require('node:test');
const assert = require('node:assert/strict');

// The four cron entry points skip cleanly while the switch is on.
//
// generateQuestion is stubbed by poisoning require.cache BEFORE the four callers
// are required. That ordering is load-bearing, not stylistic: each caller binds
// generateQuestion to a module-level const, so a stub installed afterwards is
// never seen and the test would be asserting against the real (paid) function.
//
// Each caller is checked in BOTH directions. The paused half alone is worthless:
// a function that always returned early would pass it.

const generateQuestionPath = require.resolve('./generateQuestion');

let calls = [];
require.cache[generateQuestionPath] = {
    id: generateQuestionPath,
    filename: generateQuestionPath,
    loaded: true,
    exports: async (pool, topicId, opts) => {
        calls.push({ topicId, opts });
        return [{ id: 99, question_text: 'stub question' }];
    },
};

// MUST come after the stub above.
const generateDeficitQuestion = require('./generateDeficitQuestion');
const generateNearCompleteQuestion = require('./generateNearCompleteQuestion');
const generateLowestCountQuestion = require('./generateLowestCountQuestion');
const { generateTodayQuestion } = require('../routes/dailyQuestion');
const { PAUSE_ENV } = require('./generationPause');

const CALLERS = [
    { name: 'deficit-cron', fn: generateDeficitQuestion },
    { name: 'near-complete-cron', fn: generateNearCompleteQuestion },
    { name: 'lowest-count-cron', fn: generateLowestCountQuestion },
    { name: 'daily-question-cron', fn: generateTodayQuestion },
];

// One row answers every candidate query these four issue.
const fakePool = () => {
    const queries = [];
    return {
        queries,
        query: async (text, params) => {
            queries.push({ text, params });
            return { rows: [{ id: 7, name: 'Fixture Topic', deficit: 5, question_count: 3 }] };
        },
    };
};

const run = async (fn, pauseValue, pool) => {
    const before = process.env[PAUSE_ENV];
    const logs = [];
    const originalLog = console.log;
    console.log = (...args) => logs.push(args.join(' '));
    if (pauseValue === undefined) delete process.env[PAUSE_ENV];
    else process.env[PAUSE_ENV] = pauseValue;
    try {
        await fn(pool);
    } finally {
        console.log = originalLog;
        if (before === undefined) delete process.env[PAUSE_ENV];
        else process.env[PAUSE_ENV] = before;
    }
    return logs;
};

for (const { name, fn } of CALLERS) {
    test(`${name}: paused — no generation, no queries, one skip line`, async () => {
        calls = [];
        const pool = fakePool();
        const logs = await run(fn, 'true', pool);

        assert.deepEqual(calls, [], 'must not call generateQuestion while paused');
        assert.deepEqual(pool.queries, [], 'must not even look for a candidate topic');
        assert.equal(logs.length, 1, 'exactly one log line, not silence and not a stack trace');
        assert.match(logs[0], /paused/i);
        assert.match(logs[0], new RegExp(PAUSE_ENV), 'the log must name the variable to unset');
    });

    test(`${name}: not paused — generates as before`, async () => {
        calls = [];
        const pool = fakePool();
        await run(fn, undefined, pool);

        assert.equal(calls.length, 1, 'the guard must not block a normal run');
        assert.equal(String(calls[0].topicId), '7');
        assert.ok(pool.queries.length >= 1);
    });

    test(`${name}: a paused run does not wedge the next one`, async () => {
        // The three deficit crons hold a module-level isRunning latch. If the pause
        // guard were placed after `isRunning = true`, a paused tick would leave the
        // latch set and the NEXT unpaused run would log "previous run still in
        // progress" forever — a pause you cannot switch off without a restart.
        calls = [];
        await run(fn, 'true', fakePool());
        await run(fn, 'false', fakePool());

        assert.equal(calls.length, 1, 'generation must resume immediately once the switch is off');
    });
}

test('all four callers resolve the same stubbed generateQuestion module', () => {
    // Guards against a caller importing generateQuestion by some other path (a
    // copy, a re-export), which would silently escape both the stub and the pause.
    const fs = require('fs');
    const sources = [
        './generateDeficitQuestion.js',
        './generateNearCompleteQuestion.js',
        './generateLowestCountQuestion.js',
        '../routes/dailyQuestion.js',
    ];
    for (const rel of sources) {
        const text = fs.readFileSync(require.resolve(rel), 'utf8');
        const requires = [...text.matchAll(/require\(['"]([^'"]+)['"]\)/g)].map((m) => m[1]);
        const generationImports = requires.filter((r) => /generateQuestion$/.test(r));
        assert.equal(generationImports.length, 1, `${rel} should import generateQuestion exactly once`);
        assert.equal(
            require.resolve(generationImports[0].startsWith('.')
                ? require('path').resolve(require('path').dirname(require.resolve(rel)), generationImports[0])
                : generationImports[0]),
            generateQuestionPath,
        );
    }
});
