const { test } = require('node:test');
const assert = require('node:assert/strict');

// The choke point: functions/generateQuestion.js refuses while the switch is on.
//
// This file requires the REAL generateQuestion (no stub) — which is why it is a
// separate file from generationPauseCallers.test.js, where the same module is
// stubbed in require.cache. node --test runs one process per file, so the two
// cannot contradict each other.
//
// The assertion that matters is "zero queries", not "it threw". The guard sits
// above generateQuestion's `try`, and its `finally` fires an
// `INSERT INTO ai_usage` whenever `source` is set. Move the guard one line down,
// inside the try, and every paused cron tick writes a spend record for spend that
// never happened — a lie in the only table that says what generation costs.
// That mutation turns the third test below red.

const { PAUSE_ENV } = require('./generationPause');
const generateQuestion = require('./generateQuestion');

const fakePool = () => {
    const queries = [];
    return {
        queries,
        // Answers nothing: if the guard lets a call through, the topics SELECT
        // comes back empty and generateQuestion throws topic_not_found — still
        // before any paid OpenAI call, so an escaped call is caught, not billed.
        query: async (text, params) => {
            queries.push({ text, params });
            return { rows: [] };
        },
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

test('paused: throws generation_paused and never touches the database', async () => {
    const pool = fakePool();
    await withPause('true', async () => {
        await assert.rejects(
            () => generateQuestion(pool, 1),
            (err) => err.message === 'generation_paused' && err.code === 'generation_paused',
        );
    });
    assert.deepEqual(pool.queries, [], 'a paused call must issue no queries at all');
});

test('paused: the error is NOT the too_similar sentinel the crons swallow', async () => {
    const pool = fakePool();
    await withPause('1', async () => {
        await assert.rejects(() => generateQuestion(pool, 1), (err) => {
            assert.notEqual(err.message, 'too_similar');
            assert.equal(err.name, 'GenerationPausedError');
            return true;
        });
    });
});

test('paused: writes NO ai_usage row even when a cron passes a source', async () => {
    const pool = fakePool();
    await withPause('true', async () => {
        await assert.rejects(() => generateQuestion(pool, 1, { source: 'cron_deficit' }));
    });
    const usage = pool.queries.filter((q) => /INSERT INTO ai_usage/i.test(q.text));
    assert.deepEqual(usage, [], 'the guard must sit above the try, or finally logs phantom spend');
});

test('not paused: the guard is out of the way (reaches the topics lookup)', async () => {
    const pool = fakePool();
    await withPause(undefined, async () => {
        // topic_not_found, not generation_paused: the call got past the guard and
        // into the real body. The fake pool returns no topic, so it stops there —
        // before OpenAI is ever constructed.
        await assert.rejects(() => generateQuestion(pool, 1), /topic_not_found/);
    });
    assert.equal(pool.queries.length, 1);
    assert.match(pool.queries[0].text, /FROM topics/i);
});

test('explicitly resumed (=false): also reaches the topics lookup', async () => {
    const pool = fakePool();
    await withPause('false', async () => {
        await assert.rejects(() => generateQuestion(pool, 1), /topic_not_found/);
    });
    assert.equal(pool.queries.length, 1);
});
