const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { databaseTestsSkipped, withRolledBackTransaction } = require('../functions/testDatabase.testutil');
const { listenForFetch } = require('../functions/listenForFetch.testutil');

// Which questions each topic serves once some are shared through a subtopic, as
// seen through the real routes and the real SQL. These run against PostgreSQL
// (see ../functions/testDatabase.testutil.js) and are skipped without one.
//
// The lab guide route is the only one here that calls the model, so the client is
// replaced before the route is loaded.

const { installFakeClaude, response } = require('../functions/claudeSdk.testutil');
const claude = installFakeClaude();
claude.reply = async () => response({ html: 'NEW GUIDE' });

const makeQuestionsRouter = require('./questions');
const makeProfileRouter = require('./profile');
const makeAdminQuestionsRouter = require('./adminQuestions');
const makeAdminTopicsRouter = require('./adminTopics');
const makeMergeRouter = require('./adminTopicsMerge');
const newLabGuide = require('./newLabGuide');
const { PAUSE_ENV } = require('../functions/generationPause');
const { CAP_ENV } = require('../functions/scheduledGenerationCap');

const skip = databaseTestsSkipped();

const LEARNER = 'dbtest-learner';
const ADMIN = 'dbtest-admin';

// Topics: A and B are linked to subtopic S1 (B with a cap of 2), C is linked to
// nothing, Z is soft-deleted and linked to S1, and D has no questions of its own
// and is linked to S1. S2 has no link.
const A = 900001, B = 900002, C = 900003, Z = 900004, D = 900005;
const S1 = 900001, S2 = 900002;

const FIXTURE = `
  INSERT INTO domains (id, name) VALUES (900001, 'dbtest domain');
  INSERT INTO groups (id, name, domain_id) VALUES (900001, 'dbtest group', 900001);
  INSERT INTO topics (id, name, group_id, expected_exam_questions, deleted_at, lab_guide_viable) VALUES
    (${A}, 'dbtest topic A', 900001, 10, NULL,  true),
    (${B}, 'dbtest topic B', 900001, 10, NULL,  false),
    (${C}, 'dbtest topic C', 900001, 10, NULL,  true),
    (${Z}, 'dbtest topic Z', 900001, 10, NOW(), true),
    (${D}, 'dbtest topic D', 900001, 10, NULL,  true);
  INSERT INTO subtopics (id, name) VALUES (${S1}, 'dbtest shared'), (${S2}, 'dbtest unlinked');
  INSERT INTO topic_subtopics (topic_id, subtopic_id, max_questions) VALUES
    (${A}, ${S1}, NULL), (${B}, ${S1}, 2), (${Z}, ${S1}, NULL), (${D}, ${S1}, NULL);
  INSERT INTO questions (id, question_text, options, correct_answer, topic_id, subtopic_id, deleted_at, lab_guide) VALUES
    (900001, 'q1',  '[]', 'a1',       ${A}, ${S1}, NULL,  'CACHED'),
    (900002, 'q2',  '[]', 'a2',       ${A}, ${S1}, NULL,  NULL),
    (900003, 'q3',  '[]', 'a3',       ${A}, ${S1}, NULL,  NULL),
    (900004, 'q4',  '[]', 'a4',       ${A}, NULL,  NULL,  NULL),
    (900005, 'q5',  '[]', 'a5',       ${A}, NULL,  NOW(), NULL),
    (900006, 'q6',  '[]', 'a6',       ${A}, ${S2}, NULL,  NULL),
    (900007, 'q7',  '[]', 'a7',       ${A}, ${S1}, NOW(), NULL),
    (900008, 'q8',  '[]', 'a8',       ${A}, ${S1}, NOW(), NULL),
    (900009, 'q9',  '[]', 'a9',       ${A}, ${S1}, NOW(), NULL),
    (900011, 'q11', '[]', 'same',     ${B}, NULL,  NULL,  NULL),
    (900012, 'q12', '[]', 'same',     ${B}, NULL,  NULL,  NULL),
    (900013, 'q13', '[]', 'old path', ${B}, NULL,  NULL,  NULL),
    (900014, 'q14', '[]', 'old path', ${B}, NULL,  NULL,  NULL),
    (900021, 'q21', '[]', 'a21',      ${Z}, NULL,  NULL,  NULL);
  INSERT INTO users (id, azure_oid) VALUES (900001, '${LEARNER}'), (900002, '${ADMIN}');
  INSERT INTO user_roles (user_id, role) VALUES (900002, 'admin');
  INSERT INTO goals (id, user_id, start_date, goal_date, topic) VALUES
    (900001, 900001, CURRENT_DATE, CURRENT_DATE + 30, ${A}),
    (900002, 900001, CURRENT_DATE, CURRENT_DATE + 30, ${B}),
    (900003, 900001, CURRENT_DATE, CURRENT_DATE + 30, ${D});
  -- answered_at holds UTC wall-clock time, whatever the session's time zone.
  INSERT INTO user_answers (user_id, question_id, selected_answer, is_correct, confidence, answered_at) VALUES
    (900001, 900001, 'x', false, NULL, (NOW() AT TIME ZONE 'UTC') - INTERVAL '3 days'),
    (900001, 900001, 'x', true,  2,    (NOW() AT TIME ZONE 'UTC') - INTERVAL '2 days'),
    (900001, 900001, 'x', true,  3,    (NOW() AT TIME ZONE 'UTC') - INTERVAL '1 day'),
    (900001, 900002, 'x', true,  1,    (NOW() AT TIME ZONE 'UTC')),
    (900001, 900003, 'x', true,  NULL, (NOW() AT TIME ZONE 'UTC') - INTERVAL '1 day'),
    (900001, 900007, 'x', true,  NULL, (NOW() AT TIME ZONE 'UTC') - INTERVAL '2 days'),
    (900001, 900009, 'x', true,  NULL, (NOW() AT TIME ZONE 'UTC') - INTERVAL '2 days'),
    (900001, 900011, 'x', true,  2,    (NOW() AT TIME ZONE 'UTC') - INTERVAL '1 day'),
    (900001, 900006, 'x', true,  NULL, (NOW() AT TIME ZONE 'UTC') - INTERVAL '1 day');
`;

// Runs `fn` against the real routers, mounted on a pool whose work is rolled back.
async function withApp(fn) {
    const before = { paused: process.env[PAUSE_ENV], cap: process.env[CAP_ENV] };
    delete process.env[PAUSE_ENV];
    delete process.env[CAP_ENV];
    try {
        await withRolledBackTransaction(async (pool) => {
            await pool.query(FIXTURE);
            const app = express();
            app.use(express.json());
            app.use((req, _res, next) => { req.auth = { oid: req.headers['x-oid'] }; next(); });
            app.use('/api', makeQuestionsRouter(pool));
            app.use('/api', makeProfileRouter(pool));
            app.use('/api', makeAdminQuestionsRouter(pool));
            app.use('/api', makeAdminTopicsRouter(pool));
            app.use('/api/admin/topics', makeMergeRouter(pool, (_req, _res, next) => next()));
            newLabGuide(app, pool);
            const server = await listenForFetch(app, '127.0.0.1');
            const base = `http://127.0.0.1:${server.address().port}`;
            const call = async (method, path, oid, body) => {
                const res = await fetch(base + path, {
                    method,
                    headers: { 'x-oid': oid, 'content-type': 'application/json' },
                    body: body ? JSON.stringify(body) : undefined,
                });
                return { status: res.status, body: await res.json() };
            };
            try {
                await fn({ pool, get: (path, oid) => call('GET', path, oid), post: (path, oid, body) => call('POST', path, oid, body) });
            } finally {
                await new Promise((resolve) => server.close(resolve));
            }
        });
    } finally {
        for (const [key, value] of [[PAUSE_ENV, before.paused], [CAP_ENV, before.cap]]) {
            if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
    }
}

const studied = async (get, topic) => {
    const res = await get(`/api/questions/${topic}`, LEARNER);
    assert.equal(res.status, 200);
    return res.body.map((q) => q.id).sort((x, y) => x - y);
};

test('study: a topic serves its own untagged questions and the shared ones linked to it', { skip }, () => withApp(async ({ get }) => {
    // q5 and q7 to q9 are withdrawn; q6's subtopic has no link, so nothing serves it.
    assert.deepEqual(await studied(get, A), [900001, 900002, 900003, 900004]);
}));

test("study: a link's cap serves the lowest live ids when none of the subtopic's questions are the topic's own", { skip }, () => withApp(async ({ get }) => {
    assert.deepEqual(await studied(get, B), [900001, 900002, 900011, 900012, 900013, 900014]);
}));

test('study: a topic with no link and no questions serves nothing', { skip }, () => withApp(async ({ get }) => {
    assert.deepEqual(await studied(get, C), []);
}));

test("study: under a cap the topic's own questions in the subtopic come first, then the lowest ids", { skip }, () => withApp(async ({ get, pool }) => {
    // B's link to S1 is capped at 2 and S1 so far holds only questions made for A.
    // A question made for B joins S1, and after it one made for D, whose topic id
    // is higher than B's.
    const add = (id, topic) => pool.query(
        "INSERT INTO questions (id, question_text, options, correct_answer, topic_id, subtopic_id) VALUES ($1, 'later', '[]', 'x', $2, $3)",
        [id, topic, S1]
    );
    await add(900015, B);
    await add(900016, D);
    assert.deepEqual(await studied(get, B), [900001, 900011, 900012, 900013, 900014, 900015], 'q15 takes a slot; q1 keeps the other; q2 and q16 are out');
    // An uncapped link serves all of them, whoever they were made for.
    assert.deepEqual(await studied(get, A), [900001, 900002, 900003, 900004, 900015, 900016]);

    // More of its own than the cap: the lowest of its own ids are served.
    await add(900017, B);
    await add(900018, B);
    assert.deepEqual(await studied(get, B), [900011, 900012, 900013, 900014, 900015, 900017]);

    await pool.query('UPDATE questions SET deleted_at = NOW() WHERE id IN (900015, 900017, 900018)');
    assert.deepEqual(await studied(get, B), [900001, 900002, 900011, 900012, 900013, 900014], 'withdrawing them gives the slots back to q1 and q2');
}));

test('study: withdrawing a capped shared question admits the next one', { skip }, () => withApp(async ({ get, pool }) => {
    await pool.query('UPDATE questions SET deleted_at = NOW() WHERE id = 900001');
    assert.deepEqual(await studied(get, B), [900002, 900003, 900011, 900012, 900013, 900014]);
}));

test('profile: each topic counts the questions it serves, first attempts only', { skip }, () => withApp(async ({ get }) => {
    const { status, body } = await get('/api/profile/stats', LEARNER);
    assert.equal(status, 200);
    const byTopic = Object.fromEntries(body.topics.map((t) => [t.topic_id, t]));

    assert.deepEqual(Object.keys(byTopic).map(Number).sort(), [A, B, D], 'no card for a soft-deleted linked topic or an unlinked one');

    // A serves q1 (first attempt wrong), q2, q3 and the withdrawn q7 and q9.
    assert.equal(byTopic[A].questions_answered, '5');
    assert.equal(byTopic[A].correct, '4');
    assert.equal(byTopic[A].shared_answered, '0');
    assert.equal(byTopic[A].question_count, 8, 'q1 q2 q3 q4, plus the withdrawn q5 q7 q8 q9; not q6');
    assert.equal(byTopic[A].confidence_total, 4, 'the latest confidence on q1, once, and q2');

    // B serves its own q11 plus q1 and q2 through the capped link; q3 is beyond the cap.
    // Withdrawn questions are outside the cap: q7 and q9 stay in its history
    // although q9 is the third withdrawn question on a link capped at 2.
    assert.equal(byTopic[B].questions_answered, '5');
    assert.equal(byTopic[B].correct, '4');
    assert.equal(byTopic[B].shared_answered, '4', 'q1, q2, q7 and q9 were generated for topic A');
    assert.equal(byTopic[B].question_count, 9);
    assert.equal(byTopic[B].confidence_total, 6, 'q1 at 3, q2 at 1 and q11 at 2');

    // D has no questions of its own: everything it shows arrived through the link.
    assert.equal(byTopic[D].questions_answered, '5');
    assert.equal(byTopic[D].shared_answered, '5');
    assert.equal(byTopic[D].question_count, 6);
    assert.equal(byTopic[D].last_studied, byTopic[A].last_studied);
}));

test('profile history: both series are per topic and per question', { skip }, () => withApp(async ({ get }) => {
    const { status, body } = await get('/api/profile/confidence-history', LEARNER);
    assert.equal(status, 200);
    const byTopic = Object.fromEntries(body.topics.map((t) => [t.topic_id, t]));
    assert.deepEqual(Object.keys(byTopic).map(Number).sort(), [A, B, D]);

    const totals = (t) => ({
        answered: t.accuracy.reduce((n, d) => n + d.answered, 0),
        correct: t.accuracy.reduce((n, d) => n + d.correct, 0),
    });
    assert.deepEqual(totals(byTopic[A]), { answered: 5, correct: 4 });
    assert.deepEqual(totals(byTopic[B]), { answered: 5, correct: 4 });

    // q1 rose from 2 to 3 under both topics and q2 added 1 today; B also has q11 at 2.
    assert.deepEqual(byTopic[A].data.map((d) => d.running_total), [2, 3, 4]);
    assert.deepEqual(byTopic[B].data.map((d) => d.running_total), [2, 5, 6]);
}));

test('admin: topic counts and the deficit report count live served questions', { skip }, () => withApp(async ({ get }) => {
    const topics = await get('/api/admin/topics', ADMIN);
    assert.equal(topics.status, 200);
    const count = Object.fromEntries(topics.body.map((t) => [t.id, t.question_count]));
    assert.deepEqual([count[A], count[B], count[C], count[D]], [4, 6, 0, 3]);

    const deficit = await get('/api/admin/questions/deficit', ADMIN);
    assert.equal(deficit.status, 200);
    const row = Object.fromEntries(deficit.body.rows.map((r) => [r.topic_name, r]));
    assert.deepEqual([row['dbtest topic A'].current_questions, row['dbtest topic A'].deficit], [4, 16]);
    assert.deepEqual([row['dbtest topic B'].current_questions, row['dbtest topic B'].deficit], [6, 14]);
    assert.deepEqual([row['dbtest topic C'].current_questions, row['dbtest topic C'].deficit], [0, 20]);
}));

test('generateTodayQuestion: the picked topic comes with its deficit', { skip }, () => withApp(async ({ pool }) => {
    await pool.query('UPDATE topics SET deleted_at = NOW() WHERE id <> $1 AND deleted_at IS NULL', [B]);
    let picked = null;
    const capturing = {
        query: async (text, params) => {
            const result = await pool.query(text, params);
            if (!/FROM topics t/.test(text)) return result;
            picked = result.rows;
            throw new Error('captured');
        },
    };
    await assert.rejects(require('./dailyQuestion').generateTodayQuestion(capturing), /captured/);
    assert.deepEqual(picked, [{ id: B, deficit: 14 }]);
}));

for (const job of ['generateDeficitQuestion', 'generateNearCompleteQuestion', 'generateLowestCountQuestion']) {
    test(`${job}: candidates are ranked on live served questions`, { skip }, () => withApp(async ({ pool }) => {
        // Narrow the bank to the three test topics, then let the job pick; its
        // candidate list is captured and returned empty so it generates nothing.
        await pool.query('UPDATE topics SET deleted_at = NOW() WHERE id NOT IN ($1, $2, $3) AND deleted_at IS NULL', [A, B, C]);
        let candidates = null;
        const capturing = {
            query: async (text, params) => {
                const result = await pool.query(text, params);
                if (/FROM topics t/.test(text)) { candidates = result.rows; return { rows: [] }; }
                return result;
            },
            connect: () => pool.connect(),
        };
        const log = console.log;
        console.log = () => {};
        try {
            await require(`../functions/${job}`)(capturing);
        } finally {
            console.log = log;
        }
        const measure = (row) => row.question_count ?? row.deficit;
        const byId = Object.fromEntries(candidates.map((r) => [r.id, measure(r)]));
        const expected = job === 'generateLowestCountQuestion' ? { [A]: 4, [B]: 6, [C]: 0 } : { [A]: 16, [B]: 14, [C]: 20 };
        assert.deepEqual(byId, expected);
    }));
}

test('lab guide: found by question id under a topic that serves it, not under one that does not', { skip }, () => withApp(async ({ post }) => {
    const served = await post('/api/labguides/chatgpt', LEARNER, { topicId: B, questionId: 900001, topicAnswer: 'a1' });
    assert.deepEqual([served.status, served.body.data], [200, 'CACHED']);

    const notServed = await post('/api/labguides/chatgpt', LEARNER, { topicId: C, questionId: 900001, topicAnswer: 'a1' });
    assert.equal(notServed.status, 404);

    const beyondCap = await post('/api/labguides/chatgpt', LEARNER, { topicId: B, questionId: 900003, topicAnswer: 'a3' });
    assert.equal(beyondCap.status, 404);
}));

test('lab guide: with a question id the new guide is stored on that question only', { skip }, () => withApp(async ({ post, pool }) => {
    const res = await post('/api/labguides/chatgpt', LEARNER, { topicId: B, questionId: 900011, topicAnswer: 'same' });
    assert.deepEqual([res.status, res.body.data], [200, 'NEW GUIDE']);

    const { rows } = await pool.query('SELECT id, lab_guide FROM questions WHERE id IN (900011, 900012) ORDER BY id');
    assert.deepEqual(rows, [{ id: 900011, lab_guide: 'NEW GUIDE' }, { id: 900012, lab_guide: null }]);
}));

test('lab guide: without a question id it is found and stored by topic and answer, as before', { skip }, () => withApp(async ({ post, pool }) => {
    const res = await post('/api/labguides/chatgpt', LEARNER, { topicId: B, topicAnswer: 'old path' });
    assert.deepEqual([res.status, res.body.data], [200, 'NEW GUIDE']);

    const { rows } = await pool.query('SELECT id, lab_guide FROM questions WHERE id IN (900013, 900014) ORDER BY id');
    assert.deepEqual(rows, [{ id: 900013, lab_guide: 'NEW GUIDE' }, { id: 900014, lab_guide: 'NEW GUIDE' }]);
}));

test('lab guide: a question id that is not an integer is refused', { skip }, () => withApp(async ({ post }) => {
    const res = await post('/api/labguides/chatgpt', LEARNER, { topicId: B, questionId: '900011', topicAnswer: 'same' });
    assert.equal(res.status, 400);
}));

test("merging topics moves the source's subtopic links to the target", { skip }, () => withApp(async ({ post, get, pool }) => {
    const res = await post('/api/admin/topics/merge', ADMIN, { sourceId: B, targetId: C, resolvedFields: { vendor: 'dbtest' } });
    assert.equal(res.status, 200);

    const { rows } = await pool.query('SELECT topic_id, max_questions FROM topic_subtopics WHERE subtopic_id = $1 AND topic_id IN ($2, $3)', [S1, B, C]);
    assert.deepEqual(rows, [{ topic_id: C, max_questions: 2 }]);
    assert.deepEqual(await studied(get, C), [900001, 900002, 900011, 900012, 900013, 900014]);
}));

test('a subtopic that still has questions cannot be deleted', { skip }, () => withApp(async ({ pool }) => {
    await pool.query('SAVEPOINT before_delete');
    await assert.rejects(() => pool.query('DELETE FROM subtopics WHERE id = $1', [S1]), /foreign key/);
    await pool.query('ROLLBACK TO SAVEPOINT before_delete');
}));

test('two subtopics cannot share a name that differs only in capitalisation', { skip }, () => withApp(async ({ pool }) => {
    await pool.query('SAVEPOINT before_insert');
    await assert.rejects(() => pool.query("INSERT INTO subtopics (name) VALUES ('DBTEST Shared')"), /subtopics_name_lower_key/);
    await pool.query('ROLLBACK TO SAVEPOINT before_insert');
}));

test('study: a shared question carries the settings of the topic being studied', { skip }, () => withApp(async ({ get }) => {
    const viable = async (topic) => (await get(`/api/questions/${topic}`, LEARNER)).body.find((q) => q.id === 900001).lab_guide_viable;
    assert.deepEqual([await viable(A), await viable(B)], [true, false]);
}));

test('profile: confidence earned today on a shared question counts under each topic that serves it', { skip }, () => withApp(async ({ get }) => {
    const { body } = await get('/api/profile/stats', LEARNER);
    const today = Object.fromEntries(body.goals.map((g) => [g.topic_id, g.today_confidence]));
    assert.deepEqual([today[A], today[B], today[D]], [1, 1, 1]);
}));

test('a soft-deleted topic keeps its own untagged questions', { skip }, () => withApp(async ({ pool }) => {
    const { rows } = await pool.query('SELECT question_id FROM topic_questions WHERE topic_id = $1', [Z]);
    assert.deepEqual(rows, [{ question_id: 900021 }]);
}));

test('lab guide: written from the stored answer, whatever answer the request carries', { skip }, () => withApp(async ({ post }) => {
    claude.requests.length = 0;
    const res = await post('/api/labguides/chatgpt', LEARNER, { topicId: B, questionId: 900011, topicAnswer: 'SOMETHING ELSE' });
    assert.equal(res.status, 200);
    const prompts = claude.prompts();
    assert.equal(prompts.length, 1);
    assert.ok(prompts[0].includes('same'));
    assert.ok(!prompts[0].includes('SOMETHING ELSE'));
}));

test("lab guide: a question's own topic can ask for it even when no link serves it there", { skip }, () => withApp(async ({ post }) => {
    const res = await post('/api/labguides/chatgpt', LEARNER, { topicId: A, questionId: 900006, topicAnswer: 'a6' });
    assert.deepEqual([res.status, res.body.data], [200, 'NEW GUIDE']);
}));

test('lab guide: a withdrawn question is not found', { skip }, () => withApp(async ({ post }) => {
    const res = await post('/api/labguides/chatgpt', LEARNER, { topicId: A, questionId: 900007, topicAnswer: 'a7' });
    assert.equal(res.status, 404);
}));

for (const questionId of [1.5, 0, -1, 2 ** 31, 1e20]) {
    test(`lab guide: question id ${questionId} is refused`, { skip }, () => withApp(async ({ post }) => {
        const res = await post('/api/labguides/chatgpt', LEARNER, { topicId: B, questionId, topicAnswer: 'same' });
        assert.equal(res.status, 400);
    }));
}

test('merging two topics that link the same subtopic leaves the target one link', { skip }, () => withApp(async ({ post, pool }) => {
    const res = await post('/api/admin/topics/merge', ADMIN, { sourceId: B, targetId: A, resolvedFields: { vendor: 'dbtest' } });
    assert.equal(res.status, 200);

    const { rows } = await pool.query('SELECT topic_id, max_questions FROM topic_subtopics WHERE subtopic_id = $1 AND topic_id IN ($2, $3)', [S1, A, B]);
    assert.deepEqual(rows, [{ topic_id: A, max_questions: null }]);
}));
