const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { databaseTestsSkipped, withRolledBackTransaction } = require('./testDatabase.testutil');

// Generating a question for a topic that has linked subtopics, against PostgreSQL
// (see ./testDatabase.testutil.js). The model, the embeddings and the video
// lookups are replaced before generateQuestion is loaded, because it binds them
// at require time; every test asserts on what the fake model was asked.

const prompts = [];
const logged = [];
let modelScript = [];
let vectors = {};

class FakeOpenAI {
    constructor() {
        this.responses = {
            create: async (body) => {
                prompts.push(body.input[0].content[0].text);
                if (modelScript.length === 0) throw new Error('the model was asked for more candidates than the test scripted');
                return {
                    model: 'fake',
                    usage: {},
                    output: [{ role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify(modelScript.shift()) }] }],
                };
            },
        };
        this.embeddings = {
            create: async ({ input }) => ({
                data: input.map((text) => {
                    if (!vectors[text]) throw new Error(`no test vector for "${text}"`);
                    return { embedding: vectors[text] };
                }),
            }),
        };
    }
}

const stub = (request, exports) => {
    const filename = require.resolve(request);
    require.cache[filename] = { id: filename, filename, loaded: true, exports };
};
stub('openai', FakeOpenAI);
stub('./callYoutube', async () => null);
stub('./callYoutubeShort', async () => null);

const generateQuestion = require('./generateQuestion');
const { PAUSE_ENV } = require('./generationPause');
const { CAP_ENV } = require('./scheduledGenerationCap');

const skip = databaseTestsSkipped();

// A unit vector at `degrees`; two of them have cosine cos(difference).
const at = (degrees) => [Math.cos((degrees * Math.PI) / 180), Math.sin((degrees * Math.PI) / 180)];
const sqlVector = (degrees) => `ARRAY[${at(degrees).join(',')}]::double precision[]`;

// Topic A links S1 (two live questions, one withdrawn), S2 (one live question,
// made under topic B) and S3 (one live question, link capped at 1), and has one
// untagged question of its own. Topic B links S2. Topic C links nothing and has
// one question of its own.
const A = 900001, B = 900002, C = 900003;
const S1 = 900001, S2 = 900002, S3 = 900003;

const FIXTURE = `
  INSERT INTO domains (id, name) VALUES (900001, 'dbtest domain');
  INSERT INTO groups (id, name, domain_id) VALUES (900001, 'dbtest group', 900001);
  INSERT INTO topics (id, name, group_id, expected_exam_questions) VALUES
    (${A}, 'dbtest topic A', 900001, 10), (${B}, 'dbtest topic B', 900001, 10), (${C}, 'dbtest topic C', 900001, 10);
  INSERT INTO subtopics (id, name, description) VALUES
    (${S1}, 'dbtest fuller', ''), (${S2}, 'dbtest emptier', 'What the emptier one covers.'), (${S3}, 'dbtest capped', '');
  INSERT INTO topic_subtopics (topic_id, subtopic_id, max_questions) VALUES
    (${A}, ${S1}, NULL), (${A}, ${S2}, NULL), (${A}, ${S3}, 1), (${B}, ${S2}, NULL);
  INSERT INTO questions (id, question_text, options, correct_answer, topic_id, subtopic_id, deleted_at, embedding) VALUES
    (900001, 's1 first',     '[]', 's1 answer one', ${A}, ${S1}, NULL,  ${sqlVector(90)}),
    (900002, 's1 second',    '[]', 's1 answer two', ${A}, ${S1}, NULL,  ${sqlVector(90)}),
    (900003, 's1 withdrawn', '[]', 's1 answer old', ${A}, ${S1}, NOW(), ${sqlVector(90)}),
    (900004, 's2 from B',    '[]', 'shared answer', ${B}, ${S2}, NULL,  ${sqlVector(0)}),
    (900005, 's3 only',      '[]', 's3 answer',     ${A}, ${S3}, NULL,  ${sqlVector(90)}),
    (900006, 'c own',        '[]', 'c answer',      ${C}, NULL,  NULL,  ${sqlVector(0)}),
    (900007, 'a own',        '[]', 'a own answer',  ${A}, NULL,  NULL,  ${sqlVector(0)}),
    (900008, 'a own, gone',  '[]', 'a old answer',  ${A}, NULL,  NOW(), ${sqlVector(0)});
`;

const candidate = (question_text, correct_answer) => ({
    question_text,
    correct_answer,
    options: [correct_answer, 'b', 'c', 'd'],
    explanation: 'because',
    incorrect_explanations: ['x', 'y', 'z'],
    difficulty: 5,
    importance: 2,
    youtube_keywords: 'keywords',
    example: '',
    docs_url: '',
    key_terms: [],
});

beforeEach(() => {
    prompts.length = 0;
    modelScript = [];
    vectors = {
        'a repeat': at(10), 'something new': at(80),
        'shared answer': at(0), 'c answer': at(0), 'new answer': at(0),
        's1 answer one': at(90), 's1 answer two': at(90), 's3 answer': at(90), 'a own answer': at(90),
    };
});

async function withFixture(fn) {
    const before = { paused: process.env[PAUSE_ENV], cap: process.env[CAP_ENV] };
    delete process.env[PAUSE_ENV];
    delete process.env[CAP_ENV];
    const log = console.log;
    logged.length = 0;
    console.log = (line) => { logged.push(line); };
    try {
        await withRolledBackTransaction(async (pool) => {
            await pool.query(FIXTURE);
            await fn(pool);
        });
    } finally {
        console.log = log;
        for (const [key, value] of [[PAUSE_ENV, before.paused], [CAP_ENV, before.cap]]) {
            if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
    }
}

test('the question is generated for the linked subtopic with the fewest live questions, and stored with it', { skip }, () => withFixture(async (pool) => {
    modelScript = [candidate('something new', 'new answer')];
    const row = await generateQuestion(pool, A);

    assert.equal(row.subtopic_id, S2);
    assert.equal(row.topic_id, A);
    assert.match(prompts[0], /this part of the topic: dbtest emptier\. What the emptier one covers\. Other certifications/);
    assert.doesNotMatch(prompts[0], /dbtest fuller|dbtest capped/);
}));

test("the model is shown that subtopic's questions, whichever topic made them, and the topic's own untagged ones, and no others", { skip }, () => withFixture(async (pool) => {
    modelScript = [candidate('something new', 'new answer')];
    await generateQuestion(pool, A);

    assert.match(prompts[0], /- Question: s2 from B\n {2}Correct answer: shared answer/);
    assert.match(prompts[0], /- Question: a own\n {2}Correct answer: a own answer/);
    assert.doesNotMatch(prompts[0], /s1 first|s3 only|c own|a own, gone/);
}));

test("a candidate that repeats the topic's own untagged question is rejected", { skip }, () => withFixture(async (pool) => {
    modelScript = [candidate('a repeat', 'a own answer')];
    await assert.rejects(() => generateQuestion(pool, A), /too_similar/);
}));

test('equally empty subtopics: the one with the lower id is chosen', { skip }, () => withFixture(async (pool) => {
    await pool.query('UPDATE questions SET deleted_at = NOW() WHERE id = 900001');
    modelScript = [candidate('something new', 'new answer')];
    const row = await generateQuestion(pool, A);
    assert.equal(row.subtopic_id, S1, 'S1 and S2 each have one live question');
}));

test('a candidate that repeats a question another topic made in the same subtopic is rejected', { skip }, () => withFixture(async (pool) => {
    modelScript = [candidate('a repeat', 'shared answer')];
    await assert.rejects(() => generateQuestion(pool, A), /too_similar/);

    const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM questions WHERE subtopic_id = $1', [S2]);
    assert.equal(rows[0].n, 1);

    const record = logged.map((line) => { try { return JSON.parse(line); } catch { return null; } }).find((l) => l && l.type === 'duplicate_check');
    assert.deepEqual([record.topic_id, record.subtopic_id, record.rejected], [A, S2, true]);
}));

test('withdrawn questions do not count: a subtopic whose live questions are fewer is chosen', { skip }, () => withFixture(async (pool) => {
    await pool.query('UPDATE questions SET deleted_at = NOW() WHERE id IN (900001, 900002, 900004)');
    await pool.query('INSERT INTO questions (question_text, options, correct_answer, topic_id, subtopic_id) VALUES ($1, $2, $3, $4, $5)', ['s2 newer', '[]', 'x', B, S2]);
    modelScript = [candidate('something new', 'new answer')];
    const row = await generateQuestion(pool, A);

    assert.equal(row.subtopic_id, S1, 'S1 has no live question left; S2 has one');
}));

test('a link that is at its cap is passed over, even when it is the emptiest', { skip }, () => withFixture(async (pool) => {
    await pool.query('INSERT INTO questions (question_text, options, correct_answer, topic_id, subtopic_id) VALUES ($1, $2, $3, $4, $5)', ['s2 newer', '[]', 'x', B, S2]);
    await pool.query('INSERT INTO questions (question_text, options, correct_answer, topic_id, subtopic_id) VALUES ($1, $2, $3, $4, $5)', ['s2 newest', '[]', 'x', B, S2]);
    modelScript = [candidate('something new', 'new answer')];
    const row = await generateQuestion(pool, A);

    assert.equal(row.subtopic_id, S1, 'S3 has one question and a cap of 1; S1 has two; S2 has three');
}));

test('when every linked subtopic is at its cap the question is generated for the topic alone', { skip }, () => withFixture(async (pool) => {
    await pool.query('UPDATE topic_subtopics SET max_questions = 1 WHERE topic_id = $1', [A]);
    modelScript = [candidate('something new', 'new answer')];
    const row = await generateQuestion(pool, A);

    assert.equal(row.subtopic_id, null);
    assert.doesNotMatch(prompts[0], /The question must be about this part of the topic/);
}));

test('a topic with no linked subtopic is checked against its own questions and stored untagged', { skip }, () => withFixture(async (pool) => {
    modelScript = [candidate('a repeat', 'c answer')];
    await assert.rejects(() => generateQuestion(pool, C), /too_similar/);
    assert.match(prompts[0], /- Question: c own/);
    assert.doesNotMatch(prompts[0], /The question must be about this part of the topic|s2 from B/);

    modelScript = [candidate('something new', 'new answer')];
    const row = await generateQuestion(pool, C);
    assert.equal(row.subtopic_id, null);
}));

test("a topic that only shares a subtopic is not checked against another topic's untagged questions", { skip }, () => withFixture(async (pool) => {
    // 'a repeat' with 'c answer' would repeat topic C's own question; topic B has nothing to do with it.
    vectors['c answer'] = at(60);
    modelScript = [candidate('a repeat', 'c answer')];
    const row = await generateQuestion(pool, B);
    assert.equal(row.subtopic_id, S2);
}));
