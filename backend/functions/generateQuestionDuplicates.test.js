const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

// generateQuestion's handling of a candidate that repeats an existing question.
//
// This file requires the REAL generateQuestion with its three network helpers
// replaced first: generateQuestion binds them at require time, so the stubs go
// into require.cache before it is loaded. Every test asserts on what the fake
// model was asked, which only this stub records, so a mis-ordered stub fails
// loudly instead of making real calls.

const calls = { prompts: [], embeddingInputs: [] };
let modelScript = [];
let vectors = {};

class FakeOpenAI {
    constructor() {
        this.responses = {
            create: async (body) => {
                calls.prompts.push(body.input[0].content[0].text);
                if (modelScript.length === 0) throw new Error('the model was asked for more candidates than the test scripted');
                const candidate = modelScript.shift();
                return {
                    model: 'fake',
                    usage: {},
                    output: [{ role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify(candidate) }] }],
                };
            },
        };
        this.embeddings = {
            create: async ({ input }) => {
                calls.embeddingInputs.push(input);
                return {
                    data: input.map((text) => {
                        if (!vectors[text]) throw new Error(`no test vector for "${text}"`);
                        return { embedding: vectors[text] };
                    }),
                };
            },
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
const { findDuplicate, QUESTION_SIMILARITY_THRESHOLD, ANSWER_SIMILARITY_THRESHOLD } = require('./duplicateCheck');
const { buildQuestionPrompt } = require('./questionPrompt');
const { PAUSE_ENV } = require('./generationPause');
const { CAP_ENV } = require('./scheduledGenerationCap');

const SCHEDULED = { source: 'cron_deficit' };

// A unit vector at `degrees`; two of them have cosine cos(difference).
const at = (degrees) => [Math.cos((degrees * Math.PI) / 180), Math.sin((degrees * Math.PI) / 180)];

const EXISTING = { id: 7, question_text: 'existing question', correct_answer: 'existing answer', embedding: at(0) };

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

const createPool = (existing = [EXISTING]) => {
    const pool = {
        inserted: [],
        usage: [],
        async query(text, params) {
            // The topic here has no linked subtopic; ./generateQuestionSubtopic.db.test.js covers one that has.
            if (/FROM topic_subtopics/.test(text)) return { rows: [] };
            if (/FROM topics/.test(text)) return { rows: [{ id: 1, name: 'Topic One' }] };
            if (/FROM questions/.test(text)) return { rows: existing };
            if (/INSERT INTO questions/.test(text)) {
                const row = { id: 100 + pool.inserted.length, question_text: params[0], correct_answer: params[2], embedding: params[5] };
                pool.inserted.push(row);
                return { rows: [row] };
            }
            if (/ai_usage/.test(text)) {
                pool.usage.push({ text, params });
                return { rows: [] };
            }
            throw new Error(`unexpected query: ${text}`);
        },
    };
    return pool;
};

beforeEach(() => {
    calls.prompts = [];
    calls.embeddingInputs = [];
    modelScript = [];
    delete process.env[PAUSE_ENV];
    delete process.env[CAP_ENV];
    vectors = {
        'existing answer': at(0),
        'close wording': at(25),          // 0.906 to the existing question
        'also close wording': at(-25),    // 0.906
        'far wording': at(60),            // 0.500
        'wording just over': at(35),      // 0.819
        'wording just under': at(39),     // 0.777
        'same answer': at(10),            // 0.985 to the existing answer
        'different answer': at(70),       // 0.342
        'answer just over': at(47),       // 0.682
        'answer just under': at(51.5),    // 0.623
    };
});

test('the test vectors sit on the sides of the thresholds their names claim', () => {
    const cosine = require('./similarity');
    assert.ok(cosine(vectors['wording just over'], at(0)) >= QUESTION_SIMILARITY_THRESHOLD);
    assert.ok(cosine(vectors['wording just under'], at(0)) < QUESTION_SIMILARITY_THRESHOLD);
    assert.ok(cosine(vectors['answer just over'], at(0)) >= ANSWER_SIMILARITY_THRESHOLD);
    assert.ok(cosine(vectors['answer just under'], at(0)) < ANSWER_SIMILARITY_THRESHOLD);
});

test('a scheduled job: a candidate close in wording with the same answer is replaced by a second attempt', async () => {
    modelScript = [candidate('close wording', 'same answer'), candidate('far wording', 'different answer')];
    const pool = createPool();

    const row = await generateQuestion(pool, 1, SCHEDULED);

    assert.equal(calls.prompts.length, 2, 'one retry');
    assert.equal(pool.inserted.length, 1);
    assert.equal(row.question_text, 'far wording');
});

test('the second attempt is told what the first one produced', async () => {
    modelScript = [candidate('close wording', 'same answer'), candidate('far wording', 'different answer')];
    await generateQuestion(createPool(), 1, SCHEDULED);

    assert.doesNotMatch(calls.prompts[0], /close wording/);
    assert.match(calls.prompts[1], /Question: close wording\n {2}Correct answer: same answer/);
});

test('a scheduled job: two repeats in a row are too_similar, nothing stored, no third attempt', async () => {
    modelScript = [
        candidate('close wording', 'same answer'),
        candidate('also close wording', 'same answer'),
        candidate('far wording', 'different answer'),
    ];
    const pool = createPool();

    await assert.rejects(() => generateQuestion(pool, 1, SCHEDULED), { message: 'too_similar' });

    assert.equal(calls.prompts.length, 2);
    assert.equal(pool.inserted.length, 0);
});

test('close wording with a different answer is a different question: stored on the first attempt', async () => {
    modelScript = [candidate('close wording', 'different answer')];
    const pool = createPool();

    const row = await generateQuestion(pool, 1);

    assert.equal(calls.prompts.length, 1);
    assert.equal(row.question_text, 'close wording');
});

test('the same answer under distant wording is stored, and no answers are embedded', async () => {
    modelScript = [candidate('far wording', 'same answer')];
    const pool = createPool();

    await generateQuestion(pool, 1);

    assert.equal(pool.inserted.length, 1);
    assert.deepEqual(calls.embeddingInputs, [['far wording']]);
});

test('answers are embedded in one call: the candidate first, then each close question', async () => {
    modelScript = [candidate('close wording', 'different answer')];
    await generateQuestion(createPool(), 1);

    assert.deepEqual(calls.embeddingInputs, [['close wording'], ['different answer', 'existing answer']]);
});

test('just over both thresholds is a repeat', async () => {
    modelScript = [candidate('wording just over', 'answer just over'), candidate('far wording', 'different answer')];
    const row = await generateQuestion(createPool(), 1, SCHEDULED);
    assert.equal(row.question_text, 'far wording');
});

test('wording just under its threshold is not a repeat, whatever the answer', async () => {
    modelScript = [candidate('wording just under', 'same answer')];
    const row = await generateQuestion(createPool(), 1);
    assert.equal(row.question_text, 'wording just under');
});

test('an answer just under its threshold is not a repeat, however close the wording', async () => {
    modelScript = [candidate('close wording', 'answer just under')];
    const row = await generateQuestion(createPool(), 1);
    assert.equal(row.question_text, 'close wording');
});

test('a topic with no questions stores the first candidate', async () => {
    modelScript = [candidate('close wording', 'same answer')];
    const pool = createPool([]);

    await generateQuestion(pool, 1);

    assert.equal(pool.inserted.length, 1);
    assert.match(calls.prompts[0], /\(none yet\)/);
});

test('a scheduled call that retries still records one usage row', async () => {
    modelScript = [candidate('close wording', 'same answer'), candidate('far wording', 'different answer')];
    const pool = createPool();

    await generateQuestion(pool, 1, { source: 'cron_deficit' });
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(pool.usage.length, 1);
});

test("a user's request gets one attempt: a repeat is too_similar after a single model call", async () => {
    modelScript = [candidate('close wording', 'same answer'), candidate('far wording', 'different answer')];
    const pool = createPool();

    await assert.rejects(() => generateQuestion(pool, 1), { message: 'too_similar' });

    assert.equal(calls.prompts.length, 1);
    assert.equal(pool.inserted.length, 0);
});

test('the model is shown the questions the topic already has, with their answers', async () => {
    modelScript = [candidate('far wording', 'different answer')];
    await generateQuestion(createPool(), 1);

    assert.match(calls.prompts[0], /- Question: existing question\n {2}Correct answer: existing answer/);
});

test("the stored embedding is the accepted candidate's question embedding", async () => {
    modelScript = [candidate('close wording', 'same answer'), candidate('far wording', 'different answer')];
    const pool = createPool();

    await generateQuestion(pool, 1, SCHEDULED);

    assert.deepEqual(pool.inserted[0].embedding, vectors['far wording']);
});

const captureLog = async (fn) => {
    const original = console.log;
    const lines = [];
    console.log = (line) => lines.push(line);
    try {
        await fn();
    } finally {
        console.log = original;
    }
    return lines.filter((l) => typeof l === 'string' && l.includes('"duplicate_check"')).map((l) => JSON.parse(l));
};

test('a rejected candidate is logged with its text, answer and both similarities', async () => {
    modelScript = [candidate('close wording', 'same answer')];
    const [entry, ...rest] = await captureLog(() => assert.rejects(() => generateQuestion(createPool(), 1)));

    assert.equal(rest.length, 0);
    assert.equal(entry.rejected, true);
    assert.equal(entry.topic_id, 1);
    assert.equal(entry.question_text, 'close wording');
    assert.equal(entry.correct_answer, 'same answer');
    assert.equal(entry.compared.length, 1);
    assert.equal(entry.compared[0].id, EXISTING.id);
    assert.ok(Math.abs(entry.compared[0].questionSimilarity - Math.cos((25 * Math.PI) / 180)) < 1e-9);
    assert.ok(Math.abs(entry.compared[0].answerSimilarity - Math.cos((10 * Math.PI) / 180)) < 1e-9);
});

test('a candidate close in wording that is kept is logged as not rejected', async () => {
    modelScript = [candidate('close wording', 'different answer')];
    const entries = await captureLog(() => generateQuestion(createPool(), 1));

    assert.equal(entries.length, 1);
    assert.equal(entries[0].rejected, false);
});

test('a candidate close to nothing is not logged', async () => {
    modelScript = [candidate('far wording', 'same answer')];
    assert.deepEqual(await captureLog(() => generateQuestion(createPool(), 1)), []);
});

const embedFromVectors = async (texts) => texts.map((t) => vectors[t]);

test('findDuplicate returns the question that matches, not merely the first close one', async () => {
    const closeButDifferent = { id: 1, correct_answer: 'different answer', embedding: at(5) };
    const closeAndSame = { id: 2, correct_answer: 'existing answer', embedding: at(-5) };
    const { duplicateOf, compared } = await findDuplicate({
        questionEmbedding: at(0),
        correctAnswer: 'same answer',
        existingQuestions: [closeButDifferent, closeAndSame],
        embedTexts: embedFromVectors,
    });
    assert.equal(duplicateOf, closeAndSame);
    assert.deepEqual(compared.map((c) => c.id), [1, 2]);
});

test('findDuplicate skips a stored question that has no embedding', async () => {
    const result = await findDuplicate({
        questionEmbedding: at(0),
        correctAnswer: 'same answer',
        existingQuestions: [{ id: 1, correct_answer: 'existing answer', embedding: null }],
        embedTexts: async () => { throw new Error('nothing to embed'); },
    });
    assert.deepEqual(result, { duplicateOf: null, compared: [] });
});

// [4,3] against [1,0] is exactly 0.80 and [13,14,5,3,1] against [1,0,0,0,0] is
// exactly 0.65 under ./similarity, so these sit on the thresholds themselves.
const ON_QUESTION_THRESHOLD = [4, 3];
const ON_ANSWER_THRESHOLD = [13, 14, 5, 3, 1];
const boundaryCase = ({ question, answer }) => findDuplicate({
    questionEmbedding: [1, 0],
    correctAnswer: 'candidate',
    existingQuestions: [{ id: 1, correct_answer: 'stored', embedding: question }],
    embedTexts: async () => [[1, 0, 0, 0, 0], answer],
});

test('the boundary vectors are exactly on the thresholds', () => {
    const cosine = require('./similarity');
    assert.equal(cosine([1, 0], ON_QUESTION_THRESHOLD), QUESTION_SIMILARITY_THRESHOLD);
    assert.equal(cosine([1, 0, 0, 0, 0], ON_ANSWER_THRESHOLD), ANSWER_SIMILARITY_THRESHOLD);
});

test('exactly on both thresholds is a repeat', async () => {
    const { duplicateOf } = await boundaryCase({ question: ON_QUESTION_THRESHOLD, answer: ON_ANSWER_THRESHOLD });
    assert.equal(duplicateOf.id, 1);
});

test('a hair under either threshold is not a repeat', async () => {
    const underQuestion = await boundaryCase({ question: [4, 3.001], answer: [1, 0, 0, 0, 0] });
    assert.deepEqual(underQuestion, { duplicateOf: null, compared: [] });

    const underAnswer = await boundaryCase({ question: ON_QUESTION_THRESHOLD, answer: [13, 14.001, 5, 3, 1] });
    assert.equal(underAnswer.duplicateOf, null);
    assert.equal(underAnswer.compared.length, 1);
});

test('answers that are not strings are embedded as text', async () => {
    let embedded;
    await findDuplicate({
        questionEmbedding: at(0),
        correctAnswer: 42,
        existingQuestions: [{ id: 1, correct_answer: 7, embedding: at(0) }],
        embedTexts: async (texts) => { embedded = texts; return [at(0), at(0)]; },
    });
    assert.deepEqual(embedded, ['42', '7']);
});

const template = fs.readFileSync(path.join(__dirname, '..', 'prompts', 'NewQuestionPromptV2.txt'), 'utf8');

test('the prompt fills every placeholder in the shipped template', () => {
    const prompt = buildQuestionPrompt(template, 'Topic One', [EXISTING]);

    assert.doesNotMatch(prompt, /\{\{/);
    assert.equal(prompt.split('Topic One').length - 1, template.split('{{topicName}}').length - 1);
    assert.ok(template.split('{{topicName}}').length - 1 >= 2, 'the template names the topic more than once');
});

test('the prompt lists each existing question with its answer', () => {
    const prompt = buildQuestionPrompt(template, 'Topic One', [
        EXISTING,
        { question_text: 'second question', correct_answer: 'second answer' },
    ]);

    assert.match(prompt, /- Question: existing question\n {2}Correct answer: existing answer\n- Question: second question\n {2}Correct answer: second answer/);
});

test('replacement patterns inside stored text are inserted as written', () => {
    const prompt = buildQuestionPrompt(template, 'Cost $& Billing', [
        { question_text: 'What does $1 mean in $& and $$?', correct_answer: "$` and $'" },
    ]);

    assert.match(prompt, /Generate one new multiple-choice question for topic Cost \$& Billing\./);
    assert.ok(prompt.includes('- Question: What does $1 mean in $& and $$?'));
    assert.ok(prompt.includes("Correct answer: $` and $'"));
});

// ---------------------------------------------------------------------------
// The prompt, with and without a subtopic
// ---------------------------------------------------------------------------

const PROMPT_FILE = path.join(__dirname, '..', 'prompts', 'NewQuestionPromptV2.txt');
const FOCUS_FILE = path.join(__dirname, '..', 'prompts', 'NewQuestionSubtopicFocus.txt');

test('without a subtopic the prompt is the template with its placeholder gone and nothing in its place', () => {
    const template = fs.readFileSync(PROMPT_FILE, 'utf8');
    const expected = template
        .split('{{subtopicFocus}}').join('')
        .split('{{topicName}}').join('Topic One')
        .split('{{existingQuestionsText}}').join('(none yet)');
    assert.equal(buildQuestionPrompt(template, 'Topic One', []), expected);
});

test('with a subtopic the focus sentence follows the first one on the same line and every placeholder is filled', () => {
    const template = fs.readFileSync(PROMPT_FILE, 'utf8');
    const focus = fs.readFileSync(FOCUS_FILE, 'utf8');
    const prompt = buildQuestionPrompt(template, 'Topic One', [], { name: 'Hashing.', description: 'One-way functions' }, focus);
    const [firstLine] = prompt.split(/\r?\n/);

    assert.match(firstLine, /^Generate one new multiple-choice question for topic Topic One\. The question must be about this part of the topic: Hashing\. One-way functions\. Other certifications .* specific to Topic One alone\.$/);
    assert.doesNotMatch(prompt, /\{\{\w+\}\}/);
    // The same template with a trailing line break must not push the next line down.
    assert.equal(buildQuestionPrompt(template, 'Topic One', [], { name: 'Hashing.', description: 'One-way functions' }, `${focus}\n`), prompt);
});

test("a placeholder or a replacement pattern inside a subtopic's name is inserted as written", () => {
    const template = fs.readFileSync(PROMPT_FILE, 'utf8');
    const focus = fs.readFileSync(FOCUS_FILE, 'utf8');
    const prompt = buildQuestionPrompt(template, 'Topic One', [], { name: '{{topicName}} and $& and {{existingQuestionsText}}', description: '' }, focus);
    assert.ok(prompt.includes('this part of the topic: {{topicName}} and $& and {{existingQuestionsText}}. Other certifications'));
});
