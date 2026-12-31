const { test } = require('node:test');
const assert = require('node:assert/strict');
const { runNightlyValidityChecks, MAX_CONSECUTIVE_FAILURES } = require('./nightlyValidityCheck');
const { REVIEWED_ENDPOINT } = require('./aiJobHealth');

// `outcomes` maps a question id to how its check ends. The stand-in picks the lowest id
// that is neither done nor skipped, as the real check picks the oldest.
const run = async (outcomes, total = Object.keys(outcomes).length * 90) => {
    const done = new Set();
    const checked = [];
    let calls = 0;
    const check = async (_pool, { skip }) => {
        calls++;
        const id = Object.keys(outcomes).map(Number).find((i) => !done.has(i) && !skip.includes(i));
        if (id === undefined) return null;
        checked.push(id);
        if (['passed', 'withdrawn'].includes(outcomes[id])) done.add(id);
        return { questionId: id, outcome: outcomes[id] };
    };
    const saved = { log: console.log, error: console.error };
    const errors = [];
    const recorded = [];
    const query = async (text, params) => {
        if (/^\s*SELECT COUNT/.test(text)) return { rows: [{ count: String(total) }] };
        assert.match(text, /^INSERT INTO ai_usage/);
        recorded.push({ endpoint: params[0], afterChecks: checked.length });
        return { rows: [] };
    };
    console.log = () => {};
    console.error = (...args) => errors.push(args.join(' '));
    try {
        await runNightlyValidityChecks({ query }, { check });
    } finally {
        Object.assign(console, saved);
    }
    return { checked, errors, recorded, calls };
};

test('checks a ninetieth of the bank, rounded up', async () => {
    const bank = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [i + 1, 'passed']));
    assert.deepEqual((await run(bank, 181)).checked, [1, 2, 3]);
    assert.deepEqual((await run(bank, 0)).checked, [1]);
});

test('a question whose check fails is not tried again that night, and the rest are checked', async () => {
    const { checked, errors } = await run({ 1: 'failed', 2: 'passed', 3: 'withdrawn', 4: 'failed', 5: 'passed' });
    assert.deepEqual(checked, [1, 2, 3, 4, 5]);
    assert.deepEqual(errors, []);
});

test('failures in a row end the run, with one error line', async () => {
    const { checked, errors } = await run({ 1: 'passed', 2: 'failed', 3: 'failed', 4: 'failed', 5: 'passed', 6: 'passed' });
    assert.equal(MAX_CONSECUTIVE_FAILURES, 3);
    assert.deepEqual(checked, [1, 2, 3, 4]);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /3 checks in a row failed/);
});

test('questions that never get an answer do not end the run, however many there are', async () => {
    const { checked, errors } = await run({ 1: 'no_answer', 2: 'no_answer', 3: 'no_answer', 4: 'no_answer', 5: 'passed' });
    assert.deepEqual(checked, [1, 2, 3, 4, 5]);
    assert.deepEqual(errors, []);
});

test('an answer that is no verdict still shows the provider answers: it ends a row of failures', async () => {
    const { checked } = await run({ 1: 'failed', 2: 'failed', 3: 'no_answer', 4: 'failed', 5: 'passed' });
    assert.deepEqual(checked, [1, 2, 3, 4, 5]);
});

test('a run records once that it reviewed something, at its first verdict', async () => {
    const { recorded } = await run({ 1: 'no_answer', 2: 'withdrawn', 3: 'passed' });
    assert.deepEqual(recorded, [{ endpoint: REVIEWED_ENDPOINT, afterChecks: 2 }]);
});

test('a run without a verdict records nothing', async () => {
    assert.deepEqual((await run({ 1: 'no_answer', 2: 'failed' })).recorded, []);
});

test('stops when nothing more is due', async () => {
    const { checked, calls } = await run({ 1: 'passed' }, 900);
    assert.deepEqual(checked, [1]);
    assert.equal(calls, 2, 'the check that found nothing is the last');
});
