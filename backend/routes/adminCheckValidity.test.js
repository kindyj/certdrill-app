const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { listenForFetch } = require('../functions/listenForFetch.testutil');

// POST /api/admin/check-validity/:questionId, through the real route. The model and the
// admin check are replaced before the router is required.
const { installFakeClaude, response } = require('../functions/claudeSdk.testutil');
const claude = installFakeClaude();
const adminOnlyPath = require.resolve('../middleware/adminOnly');
require.cache[adminOnlyPath] = { id: adminOnlyPath, filename: adminOnlyPath, loaded: true, exports: () => (_req, _res, next) => next() };
const makeRouter = require('./adminQuestions');

const QUESTION = { id: 42, question_text: 'What costs $&?', correct_answer: '443', topic_name: 'Networking' };
const ANSWER = { Question_validity: 90, Answer_validity: 95, Explanation: 'fine', Correct_answer: '443', docs_url: '' };

async function check(row = QUESTION) {
    const writes = [];
    const pool = {
        query: async (text, params) => {
            const sql = text.replace(/\s+/g, ' ').trim();
            if (/^SELECT/.test(sql)) return { rows: row ? [row] : [] };
            writes.push({ sql, params });
            return { rows: [] };
        },
    };
    const app = express();
    app.use('/api', makeRouter(pool));
    const server = await listenForFetch(app, '127.0.0.1');
    const { error } = console;
    console.error = () => {};
    try {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/check-validity/42`, { method: 'POST' });
        return { status: res.status, body: await res.json(), writes };
    } finally {
        console.error = error;
        server.close();
    }
}

beforeEach(() => { claude.requests.length = 0; });

test('a pass stamps the question, stores the note and answers with the scores', async () => {
    claude.script([ANSWER]);
    const { status, body, writes } = await check();
    assert.equal(status, 200);
    assert.deepEqual(body, { ...ANSWER, deleted: false });
    assert.equal(writes.length, 1);
    assert.match(writes[0].sql, /last_validated = NOW\(\), last_validity_note = \$2/);
    assert.deepEqual(writes[0].params, [42, 'fine']);
    assert.ok(claude.prompts()[0].includes('Question: What costs $&?'));
});

test('a fail withdraws the question without deleting it and keeps the original text', async () => {
    claude.script([{ ...ANSWER, Answer_validity: 89 }]);
    const { status, body, writes } = await check();
    assert.equal(status, 200);
    assert.equal(body.deleted, true);
    assert.equal(writes.length, 2);
    assert.match(writes[0].sql, /SET deleted_at = NOW\(\)/);
    assert.equal(JSON.parse(writes[1].params[1]).original_question_text, QUESTION.question_text);
});

test('no usable answer is a 500 and changes nothing', async () => {
    for (const reply of [
        async () => { throw Object.assign(new Error('gone'), { status: 404 }); },
        async () => response({ ...ANSWER, Answer_validity: 1000 }),
        async () => response(ANSWER, { stop_reason: 'refusal' }),
    ]) {
        claude.reply = reply;
        const { status, writes } = await check();
        assert.equal(status, 500);
        assert.deepEqual(writes, []);
    }
});

test('an unknown question is a 404 and no model call', async () => {
    assert.equal((await check(null)).status, 404);
    assert.equal(claude.requests.length, 0);
});
