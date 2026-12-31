const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

// One generation call that returns several questions. The model, the embeddings and the
// video lookups are replaced before generateQuestion is loaded, because it binds them at
// require time.

const { installFakeClaude, response } = require('./claudeSdk.testutil');
const claude = installFakeClaude();

let vectors = {};
class FakeOpenAI {
    constructor() {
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
const { STORED_ENDPOINT } = require('./aiJobHealth');
const { PER_CALL_ENV, DEFAULT_PER_CALL } = require('./questionsPerCall');
const { PAUSE_ENV } = require('./generationPause');
const { CAP_ENV } = require('./scheduledGenerationCap');

const at = (degrees) => [Math.cos((degrees * Math.PI) / 180), Math.sin((degrees * Math.PI) / 180)];
const SCHEDULED = { source: 'cron_deficit' };

const candidate = (question_text, correct_answer, overrides = {}) => ({
    question_text, correct_answer,
    options: ['b', correct_answer, 'c', 'd'],
    explanation: 'because', incorrect_explanations: ['x', 'y', 'z'],
    difficulty: 5, importance: 2, youtube_keywords: 'keywords', example: '', docs_url: '', key_terms: [],
    ...overrides,
});

// Three questions far apart, plus one that repeats the first.
const ONE = candidate('one', 'answer one');
const TWO = candidate('two', 'answer two');
const THREE = candidate('three', 'answer three');
const ONE_AGAIN = candidate('one again', 'answer one');

const createPool = ({ subtopic = null, failInsertOf = null } = {}) => {
    const pool = {
        inserted: [], usage: [],
        async query(text, params) {
            if (/FROM topic_subtopics/.test(text)) return { rows: subtopic ? [subtopic] : [] };
            if (/FROM topics/.test(text)) return { rows: [{ id: 1, name: 'Topic One' }] };
            if (/FROM questions/.test(text)) return { rows: [] };
            if (/INSERT INTO questions/.test(text)) {
                if (params[0] === failInsertOf) throw new Error('insert failed');
                const row = { id: 100 + pool.inserted.length, question_text: params[0], params };
                pool.inserted.push(row);
                return { rows: [row] };
            }
            if (/INSERT INTO ai_usage/.test(text)) { pool.usage.push(params[0]); return { rows: [] }; }
            throw new Error(`unexpected query: ${text}`);
        },
    };
    return pool;
};

const settle = () => new Promise((resolve) => setImmediate(resolve));
const texts = (rows) => rows.map((r) => r.question_text);
const quietly = async (fn) => {
    const saved = { log: console.log, warn: console.warn, error: console.error };
    const lines = [];
    console.log = console.warn = console.error = (...args) => lines.push(args.join(' '));
    try { return { result: await fn(), lines }; } finally { Object.assign(console, saved); }
};
const scripts = (...answers) => {
    const queue = answers.map((questions) => ({ questions }));
    claude.reply = async () => {
        if (queue.length === 0) throw new Error('the model was called more often than the test scripted');
        return response(queue.shift());
    };
};

beforeEach(() => {
    claude.requests.length = 0;
    for (const name of [PER_CALL_ENV, PAUSE_ENV, CAP_ENV]) delete process.env[name];
    vectors = {
        one: at(0), 'one again': at(5), two: at(90), three: at(180),
        'answer one': at(0), 'answer two': at(90), 'answer three': at(180),
    };
});

test('a scheduled call asks for several questions and stores each one', async () => {
    scripts([ONE, TWO, THREE]);
    const pool = createPool();
    const { result } = await quietly(() => generateQuestion(pool, 1, SCHEDULED));

    assert.deepEqual(texts(result), ['one', 'two', 'three']);
    assert.deepEqual(texts(pool.inserted), ['one', 'two', 'three']);
    assert.equal(claude.requests.length, 1, 'one paid call');
    assert.match(claude.requests[0].prompt, new RegExp(`^Generate ${DEFAULT_PER_CALL} new multiple-choice questions for topic Topic One\\.`));
});

test("a user's request asks for one question, whatever the setting", async () => {
    process.env[PER_CALL_ENV] = '5';
    scripts([ONE]);
    const { result } = await quietly(() => generateQuestion(createPool(), 1));
    assert.deepEqual(texts(result), ['one']);
    assert.match(claude.requests[0].prompt, /^Generate one new multiple-choice question for topic Topic One\./);
});

test('the setting is how many a scheduled call asks for, and no more are stored', async () => {
    process.env[PER_CALL_ENV] = '2';
    scripts([ONE, TWO, THREE]);
    const { result } = await quietly(() => generateQuestion(createPool(), 1, SCHEDULED));
    assert.match(claude.requests[0].prompt, /^Generate 2 new multiple-choice questions/);
    assert.deepEqual(texts(result), ['one', 'two'], 'an answer longer than asked for is cut');
});

test('a topic that is short of fewer questions is asked for only those', async () => {
    scripts([ONE]);
    await quietly(() => generateQuestion(createPool(), 1, { ...SCHEDULED, maxQuestions: 1 }));
    assert.match(claude.requests[0].prompt, /^Generate one new multiple-choice question /);
});

test("a subtopic link with room for fewer is not generated past its cap", async () => {
    scripts([ONE, TWO]);
    await quietly(() => generateQuestion(createPool({ subtopic: { id: 4, name: 'S', description: '', room: 2 } }), 1, SCHEDULED));
    assert.match(claude.requests[0].prompt, /^Generate 2 new multiple-choice questions/);
});

test('a question that repeats another from the same call is dropped, and the rest are stored', async () => {
    scripts([ONE, ONE_AGAIN, TWO]);
    const pool = createPool();
    const { result, lines } = await quietly(() => generateQuestion(pool, 1, SCHEDULED));

    assert.deepEqual(texts(result), ['one', 'two']);
    assert.equal(claude.requests.length, 1, 'no second paid call when something was stored');
    const record = lines.map((l) => { try { return JSON.parse(l); } catch { return {}; } }).find((l) => l.type === 'duplicate_check');
    assert.equal(record.question_text, 'one again');
    assert.equal(record.rejected, true);
    assert.equal(record.compared[0].id, null, 'a question of the same call has no id yet');
});

for (const [name, broken] of Object.entries({
    'whose answer is not one of its options': candidate('bad', 'z', { options: ['a', 'b', 'c', 'd'] }),
    'with three options': candidate('bad', 'a', { options: ['a', 'b', 'c'] }),
    'with a repeated option': candidate('bad', 'a', { options: ['a', 'b', 'b', 'd'] }),
    'with two wrong-answer explanations': candidate('bad', 'a', { incorrect_explanations: ['x', 'y'] }),
    'with a difficulty out of range': candidate('bad', 'a', { difficulty: 11 }),
    'with an importance out of range': candidate('bad', 'a', { importance: 0 }),
    'with no text': candidate('  ', 'a'),
})) {
    test(`a question ${name} is dropped, and the rest are stored`, async () => {
        scripts([broken, TWO]);
        const { result, lines } = await quietly(() => generateQuestion(createPool(), 1, SCHEDULED));
        assert.deepEqual(texts(result), ['two']);
        assert.ok(lines.some((l) => /dropped a malformed question/.test(l)));
    });
}

test('when every question is malformed the error is not too_similar', async () => {
    const broken = candidate('bad', 'z', { options: ['a', 'b', 'c', 'd'] });
    scripts([broken]);
    await quietly(() => assert.rejects(() => generateQuestion(createPool(), 1), (err) => err.code === 'unusable'));
});

test('a documentation link that is not http(s) is not stored', async () => {
    scripts([candidate('one', 'answer one', { docs_url: 'javascript:alert(1)' }), candidate('two', 'answer two', { docs_url: 'https://example.test/a' })]);
    const pool = createPool();
    await quietly(() => generateQuestion(pool, 1, SCHEDULED));
    assert.deepEqual(pool.inserted.map((r) => r.params[13]), [null, 'https://example.test/a']);
});

test('one usage row for the call, and one more that records something was stored', async () => {
    scripts([ONE, TWO]);
    const pool = createPool();
    await quietly(() => generateQuestion(pool, 1, SCHEDULED));
    await settle();
    assert.deepEqual(pool.usage.sort(), ['cron_deficit', STORED_ENDPOINT].sort());
});

test('a scheduled call that stored nothing records only the call', async () => {
    claude.reply = async () => { throw Object.assign(new Error('gone'), { status: 404 }); };
    const pool = createPool();
    await quietly(() => assert.rejects(() => generateQuestion(pool, 1, SCHEDULED), (err) => err.status === 404));
    await settle();
    assert.deepEqual(pool.usage, ['cron_deficit']);
});

test("a user's request records neither row here (checkQuota records it)", async () => {
    scripts([ONE]);
    const pool = createPool();
    await quietly(() => generateQuestion(pool, 1));
    await settle();
    assert.deepEqual(pool.usage, []);
});

test('an insert that fails after another was stored still records the stored one', async () => {
    scripts([ONE, TWO]);
    const pool = createPool({ failInsertOf: 'two' });
    await quietly(() => assert.rejects(() => generateQuestion(pool, 1, SCHEDULED), /insert failed/));
    await settle();
    assert.ok(pool.usage.includes(STORED_ENDPOINT));
});
