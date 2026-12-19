const { test } = require('node:test');
const assert = require('node:assert/strict');

// Regression tests for issue #61.
//
// The nightly validity cron used to HARD-delete a question AND every
// user_answers row attached to it whenever gpt-5-mini scored it <= 89 —
// destroying user history (streaks, accuracy, confidence) with no undo, and
// throwing away the original question text. Josh's chosen policy (option D):
// keep the same >89 cutoff but make it NON-destructive — soft-delete (set
// deleted_at) instead of DELETE, and never touch user_answers.
//
// These tests drive the REAL shipped validityCheck() against a recording fake
// pool and a stubbed OpenAI response, and assert the properties that matter:
//   1. score > 89  -> pass: stamp last_validated, no delete, no soft-delete.
//   2. score <= 89 -> soft-delete: UPDATE questions SET deleted_at, and
//      CRUCIALLY no `DELETE FROM questions` and no `DELETE FROM user_answers`
//      anywhere, so user history survives.
//   3. the feedback snapshot preserves the ORIGINAL question_text +
//      correct_answer, so a wrong AI call is recoverable.

// ── Stub the 'openai' module BEFORE requiring validityCheck ──────────────────
// validityCheck does `const OpenAI = require('openai')` at load and
// `new OpenAI(...)` internally, so we replace it in the require cache. The
// canned model output is read from a mutable outer variable so each test can
// set a different score without re-requiring the module.
let cannedModelJson = {};
const openaiPath = require.resolve('openai');
class FakeOpenAI {
    constructor() {
        this.responses = {
            create: async () => ({
                model: 'gpt-5-mini-stub',
                usage: { input_tokens: 1, output_tokens: 1 },
                output: [{
                    role: 'assistant',
                    content: [{ type: 'output_text', text: JSON.stringify(cannedModelJson) }],
                }],
            }),
        };
    }
}
require.cache[openaiPath] = {
    id: openaiPath, filename: openaiPath, loaded: true, exports: FakeOpenAI,
};

process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'sk-test-stub';
const validityCheck = require('./validityCheck');

const QUESTION_ROW = {
    id: 42,
    question_text: 'What port does HTTPS use by default?',
    correct_answer: '443',
    last_validated: null,
    topic_name: 'Networking',
};

// A fake pool that records every query and returns canned results routed by the
// SQL. If validityCheck ever issues a DELETE (the #61 regression), it is
// recorded here and the assertions below catch it.
function makeRecordingPool(questionRow) {
    const calls = [];
    return {
        calls,
        query: async (sql, params) => {
            const flat = String(sql).replace(/\s+/g, ' ').trim();
            calls.push({ sql: flat, params });
            if (/SELECT q\.question_text.*FROM questions q/i.test(flat)) {
                return { rows: questionRow ? [questionRow] : [] };
            }
            if (/RETURNING \*/i.test(flat)) {
                return { rows: [{ ...questionRow, deleted_at: 'now' }] };
            }
            return { rows: [] };
        },
    };
}

const deletes = (pool) => pool.calls.filter(c => /\bDELETE\b/i.test(c.sql));
const feedbackInsert = (pool) =>
    pool.calls.find(c => /INSERT INTO feedback/i.test(c.sql));

test('score > 89: passes — stamps last_validated, never deletes or hides', async () => {
    cannedModelJson = { Answer_validity: 95, Question_validity: 95, Correct_answer: '443', docs_url: '' };
    const pool = makeRecordingPool(QUESTION_ROW);

    await validityCheck({}, pool);

    // No destructive or soft-delete writes at all on a pass.
    assert.equal(deletes(pool).length, 0, 'a passing question must never be DELETEd');
    assert.ok(
        !pool.calls.some(c => /deleted_at\s*=\s*NOW\(\)/i.test(c.sql)),
        'a passing question must not be soft-deleted'
    );
    assert.ok(
        pool.calls.some(c => /UPDATE questions SET last_validated = NOW\(\)/i.test(c.sql)),
        'a passing question must have last_validated stamped'
    );
});

// Both of these scored <= 89. Under the OLD code both were hard-deleted along
// with their user_answers; 80 is the "mostly accurate, minor imprecision" band
// the prompt itself calls salvageable. Both must now soft-delete, non-destructively.
for (const score of [89, 80, 40]) {
    test(`score ${score} (<= 89): soft-deletes — no DELETE, no user_answers touched`, async () => {
        cannedModelJson = {
            Answer_validity: score,
            Question_validity: score,
            Correct_answer: 'Port 443 (HTTPS/TLS)',
            Explanation: 'stubbed',
            docs_url: 'https://example.test',
        };
        const pool = makeRecordingPool(QUESTION_ROW);

        await validityCheck({}, pool);

        // The heart of #61: NOTHING is destroyed.
        assert.equal(
            deletes(pool).length, 0,
            'validity check must never issue any DELETE (questions or user_answers)'
        );
        assert.ok(
            !pool.calls.some(c => /user_answers/i.test(c.sql)),
            'user_answers must never be touched by a validity check'
        );

        // The question is hidden, not removed.
        assert.ok(
            pool.calls.some(c => /UPDATE questions SET deleted_at = NOW\(\)/i.test(c.sql)),
            'a failing question must be soft-deleted (deleted_at set)'
        );

        // The original text + answer are snapshotted for recovery.
        const fb = feedbackInsert(pool);
        assert.ok(fb, 'a question_validity feedback row must be inserted');
        const metadata = JSON.parse(fb.params[1]);
        assert.equal(metadata.original_question_text, QUESTION_ROW.question_text);
        assert.equal(metadata.original_correct_answer, QUESTION_ROW.correct_answer);
        assert.equal(metadata.question_id, QUESTION_ROW.id);
    });
}

test('the SELECT that picks a question to check excludes soft-deleted rows', async () => {
    cannedModelJson = { Answer_validity: 95 };
    const pool = makeRecordingPool(QUESTION_ROW);

    await validityCheck({}, pool);

    const select = pool.calls.find(c => /SELECT q\.question_text.*FROM questions q/i.test(c.sql));
    assert.ok(select, 'validityCheck must SELECT a candidate question');
    assert.ok(
        /q\.deleted_at IS NULL/i.test(select.sql),
        'the candidate SELECT must exclude soft-deleted questions or it re-picks them forever'
    );
});
