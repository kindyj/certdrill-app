const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { Pool } = require('pg');
const { installFakeClaude } = require('../functions/claudeSdk.testutil');
const { databaseTestsSkipped, withRolledBackTransaction } = require('../functions/testDatabase.testutil');

// The free daily question limit through the real study routes, GET /api/me and the real
// SQL. These run against PostgreSQL (see ../functions/testDatabase.testutil.js) and are
// skipped without one.

// The generation route's model call is replaced before the route is loaded, by one that
// adds a question to the topic.
const NEW_QUESTION = 960050;
let generated = 0;
const generatePath = require.resolve('../functions/generateQuestion');
require.cache[generatePath] = {
    id: generatePath,
    filename: generatePath,
    loaded: true,
    exports: async (pool, topicId) => {
        generated += 1;
        const { rows } = await pool.query(
            "INSERT INTO questions (id, question_text, options, correct_answer, topic_id) VALUES ($1, 'generated', '[]', 'x', $2) RETURNING *",
            [NEW_QUESTION, topicId]);
        return rows;
    },
};

// No test here reaches the model; the stand-in throws if one does.
installFakeClaude();

require('express-async-errors'); // as server.js does, before any router is made
const makeQuestionsRouter = require('./questions');
const newQuestion = require('./newQuestion');
const newLabGuide = require('./newLabGuide');
const checkQuota = require('../middleware/checkQuota');
const errorHandler = require('../middleware/errorHandler');
const { aiGenerationLimiter } = require('../middleware/aiLimiters');
const me = require('./me');
const { setupDailyQuestion } = require('./dailyQuestion');
const { PAYWALL_ENV } = require('../functions/paywallSwitch');
const { FREE_DAILY_QUESTION_LIMIT, SERVE_LOCK_KEY } = require('../functions/freeQuestionLimit');

const skip = databaseTestsSkipped();

const FREE = 'dbtest-limit-free';
const OTHER = 'dbtest-limit-other';
const ADMIN = 'dbtest-limit-admin';
const BETA = 'dbtest-limit-beta';
const SUBSCRIBER = 'dbtest-limit-subscriber';
const USER_ID = { [FREE]: 960001, [OTHER]: 960002, [ADMIN]: 960003, [BETA]: 960004, [SUBSCRIBER]: 960005 };

// Topic A has eight questions, B three and EMPTY none.
const A = 960001, B = 960002, EMPTY = 960003;
const A_IDS = Array.from({ length: 8 }, (_, i) => 960001 + i);
const B_IDS = [960011, 960012, 960013];

// The schedules fix the study order: a topic's questions are due in id order.
const FIXTURE = `
  INSERT INTO domains (id, name) VALUES (960001, 'dbtest limit domain');
  INSERT INTO groups (id, name, domain_id) VALUES (960001, 'dbtest limit group', 960001);
  INSERT INTO topics (id, name, group_id, expected_exam_questions) VALUES
    (${A}, 'dbtest limit A', 960001, 10), (${B}, 'dbtest limit B', 960001, 10), (${EMPTY}, 'dbtest limit empty', 960001, 10);
  INSERT INTO questions (id, question_text, options, correct_answer, explanation, topic_id)
    SELECT id, 'question ' || id, '["x","y"]', 'x', 'because', CASE WHEN id < 960010 THEN ${A} ELSE ${B} END
    FROM UNNEST(ARRAY[${[...A_IDS, ...B_IDS]}]) AS id;
  INSERT INTO users (id, azure_oid) VALUES ${Object.entries(USER_ID).map(([oid, id]) => `(${id}, '${oid}')`).join(', ')};
  INSERT INTO user_question_srs (user_id, question_id, next_review_at)
    SELECT u.id, q.id, TIMESTAMPTZ '2020-01-01' + (q.id - 960000) * INTERVAL '1 minute'
    FROM users u, questions q WHERE u.id BETWEEN 960001 AND 960005 AND q.id BETWEEN 960001 AND 960013;
  INSERT INTO goals (id, user_id, start_date, goal_date, topic) VALUES (960001, 960001, '2026-01-01', '2026-02-01', ${A});
  INSERT INTO user_roles (user_id, role) VALUES (${USER_ID[ADMIN]}, 'admin'), (${USER_ID[BETA]}, 'beta_tester');
  INSERT INTO stripe_subscriptions (id, user_id, stripe_customer_id, status, current_period_end)
    VALUES ('sub_dbtest_limit', ${USER_ID[SUBSCRIBER]}, 'cus_dbtest_limit', 'active', NOW() + INTERVAL '1 year');
`;

// `value` is what the variable is set to; null leaves it unset.
async function withPaywall(value, fn) {
    const before = process.env[PAYWALL_ENV];
    if (value === null) delete process.env[PAYWALL_ENV]; else process.env[PAYWALL_ENV] = value;
    try {
        return await fn();
    } finally {
        if (before === undefined) delete process.env[PAYWALL_ENV]; else process.env[PAYWALL_ENV] = before;
    }
}

async function withServer(pool, fn) {
    const app = express();
    app.use(express.json());
    setupDailyQuestion(app, pool);
    app.use('/api', (req, _res, next) => { req.auth = { oid: req.headers['x-oid'] }; next(); });
    app.use('/api/questions/chatgpt', aiGenerationLimiter, checkQuota(pool, 'question_generation', 10));
    app.use('/api', makeQuestionsRouter(pool));
    app.use('/api', me(pool));
    newQuestion(app, pool);
    newLabGuide(app, pool);
    app.use(errorHandler);
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const get = async (path, oid = FREE) => {
        const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers: { 'x-oid': oid } });
        const body = await res.json();
        // checkQuota settles its row once the response has finished.
        await new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
        return { status: res.status, body, remaining: res.headers.get('ratelimit-remaining') };
    };
    const labGuide = async (body, oid = FREE) => {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/api/labguides/chatgpt`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-oid': oid },
            body: JSON.stringify(body),
        });
        return { status: res.status, body: await res.json() };
    };
    try {
        return await fn(get, labGuide);
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
}

// Runs `fn` on the fixture with the paywall set to `paywall`. The pool's work is rolled
// back, and `queries` collects the text of everything the routes run.
const withApp = (fn, { paywall = 'true' } = {}) => withPaywall(paywall, () => withRolledBackTransaction(async (pool) => {
    await pool.query(FIXTURE);
    const queries = [];
    const recording = {
        query: (text, params) => { queries.push(text); return pool.query(text, params); },
        connect: async () => {
            const client = await pool.connect();
            return { ...client, query: (text, params) => { queries.push(text); return client.query(text, params); } };
        },
    };
    await withServer(recording, (get, labGuide) => fn({ get, labGuide, pool, queries }));
}));

const ids = (rows) => rows.map((q) => q.id);
const sorted = (list) => [...list].sort((x, y) => x - y);
const recorded = async (pool, oid = FREE) => (await pool.query(
    'SELECT question_id FROM daily_question_serves WHERE user_id = $1 ORDER BY question_id', [USER_ID[oid]]
)).rows.map((r) => r.question_id);

// Puts now() in front of the built-in for the rest of the transaction, so the queries
// under test read this time as the database's clock.
async function setDatabaseClock(pool, time) {
    await pool.query(`
        CREATE SCHEMA IF NOT EXISTS dbtest_clock;
        CREATE OR REPLACE FUNCTION dbtest_clock.now() RETURNS timestamptz LANGUAGE sql STABLE
            AS $$ SELECT TIMESTAMPTZ '${time}' $$;
        SET LOCAL search_path = dbtest_clock, pg_catalog, public;
    `);
}

const LIMIT_REACHED = { error: 'daily_limit_reached', limit: 5, served: 5 };
function assertLimitReached(res, message) {
    assert.equal(res.status, 402, message);
    const { resetsAt, ...rest } = res.body;
    assert.deepEqual(rest, LIMIT_REACHED, message);
    assert.match(resetsAt, /^\d{4}-\d\d-\d\dT00:00:00\.000Z$/, message);
}

test('the free limit is 5', () => assert.equal(FREE_DAILY_QUESTION_LIMIT, 5));

test('a topic list is trimmed to the first 5 questions in study order, and they are recorded', { skip }, () => withApp(async ({ get, pool }) => {
    const res = await get(`/api/questions/${A}`);
    assert.equal(res.status, 200);
    assert.deepEqual(ids(res.body), A_IDS.slice(0, 5));
    assert.equal(res.body[0].correct_answer, 'x', 'each question is sent whole');
    assert.deepEqual(await recorded(pool), A_IDS.slice(0, 5));
}));

test('with-goal is trimmed the same way and keeps the goal', { skip }, () => withApp(async ({ get }) => {
    const res = await get(`/api/questions/${A}/with-goal`);
    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(res.body), ['questions', 'goal']);
    assert.deepEqual(ids(res.body.questions), A_IDS.slice(0, 5));
    assert.ok(res.body.goal.goal_date);
}));

test('Study Everything is trimmed to 5 and serves the same 5 again', { skip }, () => withApp(async ({ get, pool }) => {
    const first = await get('/api/questions/random');
    assert.equal(first.status, 200);
    assert.equal(first.body.length, 5);
    assert.deepEqual(await recorded(pool), sorted(ids(first.body)));

    // 60 questions that are due and never rated come ahead of the 5, whose schedules are
    // moved on, so the plain sample of 50 no longer holds them.
    await pool.query(`INSERT INTO questions (id, question_text, options, correct_answer, topic_id)
        SELECT id, 'later', '[]', 'x', ${B} FROM GENERATE_SERIES(960101, 960160) AS id`);
    await pool.query("UPDATE user_question_srs SET next_review_at = NOW() + INTERVAL '3 days' WHERE user_id = $1", [USER_ID[FREE]]);
    const again = await get('/api/questions/random');
    assert.equal(again.status, 200);
    assert.deepEqual(sorted(ids(again.body)), sorted(ids(first.body)));
    assert.equal((await recorded(pool)).length, 5);
}));

test('a question served again the same day is not counted again', { skip }, () => withApp(async ({ get, pool }) => {
    assert.deepEqual(ids((await get(`/api/questions/${B}`)).body), B_IDS);
    for (const path of [`/api/questions/${B}`, `/api/questions/${B}/with-goal`, `/api/questions/${B}`]) {
        assert.equal((await get(path)).status, 200);
    }
    assert.deepEqual(await recorded(pool), B_IDS, 'three reloads of three questions are still three');

    // The other two of the day's five are still there.
    assert.deepEqual(ids((await get(`/api/questions/${A}`)).body), A_IDS.slice(0, 2));
    assert.deepEqual(ids((await get(`/api/questions/${B}`)).body), B_IDS, 'and at the limit, served ones still come back');
}));

test('at the limit every study route answers 402 when nothing it could send was served today', { skip }, () => withApp(async ({ get, pool }) => {
    await get(`/api/questions/${A}`);
    assertLimitReached(await get(`/api/questions/${B}`), 'topic');
    assertLimitReached(await get(`/api/questions/${B}/with-goal`), 'with-goal');
    assertLimitReached(await get(`/api/questions/${EMPTY}`), 'a topic without questions');

    // Study Everything can send the five served today, unless they are withdrawn. A
    // withdrawn question still counts.
    assert.equal((await get('/api/questions/random')).body.length, 5);
    await pool.query('UPDATE questions SET deleted_at = NOW() WHERE id = ANY($1)', [A_IDS.slice(0, 5)]);
    assertLimitReached(await get('/api/questions/random'), 'random');
    assertLimitReached(await get(`/api/questions/${A}`), 'the same topic');
}));

test('a topic without questions answers an empty list below the limit', { skip }, () => withApp(async ({ get, pool }) => {
    const res = await get(`/api/questions/${EMPTY}`);
    assert.deepEqual([res.status, res.body], [200, []]);
    assert.deepEqual(await recorded(pool), []);
}));

test('deleting a served question does not give its place back', { skip }, () => withApp(async ({ get, pool }) => {
    await get(`/api/questions/${A}`);
    await pool.query('DELETE FROM questions WHERE id = $1', [A_IDS[0]]);
    assert.deepEqual(ids((await get(`/api/questions/${A}`)).body), A_IDS.slice(1, 5));
}));

test("one user's questions do not count for another", { skip }, () => withApp(async ({ get, pool }) => {
    await get(`/api/questions/${A}`);
    assert.deepEqual(ids((await get(`/api/questions/${B}`, OTHER)).body), B_IDS);
    assert.deepEqual(await recorded(pool, OTHER), B_IDS);
}));

for (const [kind, oid] of [['an admin', ADMIN], ['a beta tester', BETA], ['a subscriber', SUBSCRIBER]]) {
    test(`${kind} has no limit and nothing is recorded`, { skip }, () => withApp(async ({ get, pool }) => {
        assert.deepEqual(ids((await get(`/api/questions/${A}`, oid)).body), A_IDS);
        assert.deepEqual(ids((await get(`/api/questions/${B}/with-goal`, oid)).body.questions), B_IDS);
        assert.ok((await get('/api/questions/random', oid)).body.length >= A_IDS.length + B_IDS.length);
        assert.deepEqual(await recorded(pool, oid), []);
        assert.deepEqual((await get('/api/me', oid)).body.paywall, { enabled: true, limit: 5, served: 0, unlimited: true });
    }));
}

test('a subscription that has ended no longer lifts the limit', { skip }, () => withApp(async ({ get, pool }) => {
    await pool.query("UPDATE stripe_subscriptions SET current_period_end = NOW() - INTERVAL '1 second' WHERE id = 'sub_dbtest_limit'");
    assert.equal((await get(`/api/questions/${A}`, SUBSCRIBER)).body.length, 5);
}));

for (const value of [null, 'false', 'not-a-value']) {
    test(`switch ${value === null ? 'unset' : `set to "${value}"`}: every question is sent and the limit runs no query`, { skip }, () => withApp(async ({ get, pool, queries }) => {
        // Rows from a time the paywall was on change nothing either.
        await pool.query(`INSERT INTO daily_question_serves (user_id, served_on, question_id)
            SELECT $1, (NOW() AT TIME ZONE 'UTC')::date, UNNEST($2::int[])`, [USER_ID[FREE], A_IDS.slice(0, 5)]);

        assert.deepEqual(ids((await get(`/api/questions/${A}`)).body), A_IDS);
        assert.deepEqual(ids((await get(`/api/questions/${B}/with-goal`)).body.questions), B_IDS);
        assert.ok((await get('/api/questions/random')).body.length >= A_IDS.length + B_IDS.length);
        assert.ok(!queries.some((text) => /daily_question_serves|user_roles|stripe_subscriptions|advisory/.test(text)));

        assert.deepEqual((await get('/api/me')).body.paywall, { enabled: false });
        assert.ok(!queries.some((text) => /daily_question_serves/.test(text)));
        assert.equal((await recorded(pool)).length, 5);
    }, { paywall: value }));
}

test('GET /api/me counts the questions served today', { skip }, () => withApp(async ({ get }) => {
    const paywall = async () => (await get('/api/me')).body.paywall;
    assert.deepEqual(await paywall(), { enabled: true, limit: 5, served: 0, unlimited: false });
    await get(`/api/questions/${B}`);
    assert.deepEqual(await paywall(), { enabled: true, limit: 5, served: 3, unlimited: false });
    await get(`/api/questions/${A}`);
    assert.deepEqual(await paywall(), { enabled: true, limit: 5, served: 5, unlimited: false });
}));

test('the public daily question is not counted', { skip }, () => withApp(async ({ get, pool }) => {
    await get(`/api/questions/${A}`);
    const res = await get('/api/daily-question');
    assert.equal(res.status, 200);
    assert.ok(res.body.id);
    assert.equal((await recorded(pool)).length, 5);
}));

const GENERATE = `/api/questions/chatgpt/generate/${B}`;
const usageRows = async (pool, oid = FREE) => (await pool.query(
    'SELECT COUNT(*)::int AS n FROM ai_usage WHERE user_id = $1', [USER_ID[oid]])).rows[0].n;

test('generating with nothing left today answers the same 402, starts no paid call and costs nothing', { skip }, () => withApp(async ({ get, pool }) => {
    await get(`/api/questions/${A}`);
    generated = 0;
    const first = await get(GENERATE);
    assertLimitReached(first);
    const second = await get(GENERATE);
    assertLimitReached(second);
    assert.equal(generated, 0);
    assert.equal(await usageRows(pool), 0, 'no quota row is kept');
    assert.ok(first.remaining !== null);
    assert.equal(second.remaining, first.remaining, 'the limiter gave the hit back');
}));

test('a question generated with some of the day left is served and counted like any other', { skip }, () => withApp(async ({ get, pool }) => {
    await get(`/api/questions/${B}`);
    generated = 0;
    assert.deepEqual((await get(GENERATE)).body, { success: true });
    assert.equal(generated, 1);
    assert.equal(await usageRows(pool), 1);
    assert.deepEqual(await recorded(pool), B_IDS, 'counted when it is sent, not when it is made');
    assert.deepEqual(sorted(ids((await get(`/api/questions/${B}`)).body)), [...B_IDS, NEW_QUESTION]);
    assert.deepEqual(await recorded(pool), [...B_IDS, NEW_QUESTION]);
}));

for (const [kind, oid, paywall] of [['the paywall off', FREE, 'false'], ['an admin', ADMIN, 'true'], ['a beta tester', BETA, 'true'], ['a subscriber', SUBSCRIBER, 'true']]) {
    test(`generation goes ahead for ${kind}, whatever was served today`, { skip }, () => withApp(async ({ get, pool, queries }) => {
        await pool.query(`INSERT INTO daily_question_serves (user_id, served_on, question_id)
            SELECT $1, (NOW() AT TIME ZONE 'UTC')::date, UNNEST($2::int[])`, [USER_ID[oid], A_IDS.slice(0, 5)]);
        assert.deepEqual((await get(GENERATE, oid)).body, { success: true });
        assert.equal(await usageRows(pool, oid), 1);
        // checkQuota resolves the user once; with the paywall off the route does not again.
        if (paywall === 'false') assert.equal(queries.filter((text) => /INSERT INTO users/.test(text)).length, 1);
    }, { paywall }));
}

test("a lab guide is given for the user's own serves of today, and no others", { skip }, () => withApp(async ({ labGuide, pool }) => {
    await pool.query("UPDATE questions SET lab_guide = 'guide ' || id WHERE topic_id IN ($1, $2)", [A, B]);
    const serve = (oid, id, daysAgo) => pool.query(`INSERT INTO daily_question_serves (user_id, served_on, question_id)
        VALUES ($1, (NOW() AT TIME ZONE 'UTC')::date - $3::int, $2)`, [USER_ID[oid], id, daysAgo]);
    const [yesterdays, others, today, unserved] = A_IDS;
    await serve(FREE, yesterdays, 1);
    await serve(OTHER, others, 0);
    await serve(FREE, today, 0);

    const ask = (questionId) => labGuide({ topicId: A, topicAnswer: 'x', questionId });
    const given = await ask(today);
    assert.deepEqual([given.status, given.body.data], [200, `guide ${today}`]);
    for (const [what, id] of [['served yesterday', yesterdays], ['served to another user', others], ['not served', unserved]]) {
        const res = await ask(id);
        assert.deepEqual([res.status, res.body.error, res.body.served], [402, 'daily_limit_reached', 1], what);
    }

    // Without an id every question of the topic matches the answer; the served one is taken.
    assert.equal((await labGuide({ topicId: A, topicAnswer: 'x' })).body.data, `guide ${today}`);
    assert.equal((await labGuide({ topicId: B, topicAnswer: 'x' })).status, 402);
    assert.deepEqual(await recorded(pool), sorted([yesterdays, today]), 'asking for a guide records nothing');
}));

// The session zones are the two furthest from UTC on each side: at any moment the date in
// at least one of them is not the UTC date.
for (const zone of ['UTC', 'Etc/GMT-14', 'Etc/GMT+12']) {
    test(`the limit resets at midnight UTC by the database clock (session zone ${zone})`, { skip }, () => withApp(async ({ get, pool }) => {
        await pool.query(`SET LOCAL TIME ZONE '${zone}'`);

        await setDatabaseClock(pool, '2026-03-10 00:00:00+00');
        assert.deepEqual(ids((await get(`/api/questions/${B}`)).body), B_IDS);
        await setDatabaseClock(pool, '2026-03-10 12:00:00+00');
        assert.deepEqual(ids((await get(`/api/questions/${A}`)).body), A_IDS.slice(0, 2), 'the same UTC day: two left');

        await pool.query('UPDATE questions SET deleted_at = NOW() WHERE id = ANY($1)', [A_IDS.slice(0, 2)]);
        await setDatabaseClock(pool, '2026-03-10 23:59:59.999+00');
        const last = await get(`/api/questions/${A}`);
        assertLimitReached(last, 'the last moment of the day');
        assert.equal(last.body.resetsAt, '2026-03-11T00:00:00.000Z');
        assert.equal((await get('/api/me')).body.paywall.served, 5);

        await setDatabaseClock(pool, '2026-03-11 00:00:00+00');
        assert.equal((await get('/api/me')).body.paywall.served, 0);
        assert.deepEqual(ids((await get(`/api/questions/${A}`)).body), A_IDS.slice(2, 7), 'five new ones the next day');
        const { rows } = await pool.query(
            'SELECT served_on::text AS day, COUNT(*)::int AS n FROM daily_question_serves WHERE user_id = $1 GROUP BY 1 ORDER BY 1', [USER_ID[FREE]]);
        assert.deepEqual(rows, [{ day: '2026-03-10', n: 5 }, { day: '2026-03-11', n: 5 }]);
    }));
}

test('when the subscription lookup fails a study route answers 500, and roles still exempt', { skip }, () => withPaywall('true', () => withRolledBackTransaction(async (pool) => {
    await pool.query(FIXTURE);
    const failing = {
        query: async (text, params) => {
            if (/stripe_subscriptions/.test(text)) throw new Error('lookup failed');
            return pool.query(text, params);
        },
        connect: () => pool.connect(),
    };
    const { error } = console;
    console.error = () => {};
    try {
        await withServer(failing, async (get) => {
            for (const path of [`/api/questions/${A}`, `/api/questions/${A}/with-goal`, '/api/questions/random']) {
                const res = await get(path);
                assert.deepEqual([res.status, res.body], [500, { error: 'Database query error' }], path);
            }
            generated = 0;
            assert.equal((await get(GENERATE)).status, 500);
            assert.deepEqual([generated, await usageRows(pool)], [0, 0], 'generation is refused too, and free');
            for (const oid of [ADMIN, BETA]) assert.equal((await get(`/api/questions/${A}`, oid)).body.length, A_IDS.length);
        });
    } finally {
        console.error = error;
    }
    assert.deepEqual(await recorded(pool), []);
})));

// Requests that overlap need real connections, which a rolled-back transaction cannot
// give, so the next two tests commit a user and remove it afterwards. The questions are not
// committed: the study query is answered here with two per topic, all different.
const CONCURRENT = { id: 960090, oid: 'dbtest-limit-concurrent' };

async function withCommittedUser(fn) {
    const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 10 });
    // Its daily_question_serves rows go with it.
    const cleanUp = () => pool.query('DELETE FROM users WHERE id = $1', [CONCURRENT.id]);
    try {
        await cleanUp();
        await pool.query('INSERT INTO users (id, azure_oid) VALUES ($1, $2)', [CONCURRENT.id, CONCURRENT.oid]);
        await withPaywall('true', () => fn(pool));
    } finally {
        await cleanUp();
        await pool.end();
    }
}

test('requests that arrive together at 4 of 5 are served one more question between them', { skip, timeout: 60_000 }, () => withCommittedUser(async (pool) => {
    await pool.query(`INSERT INTO daily_question_serves (user_id, served_on, question_id)
        SELECT $1, (NOW() AT TIME ZONE 'UTC')::date, UNNEST(ARRAY[1, 2, 3, 4])`, [CONCURRENT.id]);
    const overlapping = {
        query: async (text, params) => (/topic_questions tq/.test(text)
            ? { rows: [{ id: params[1] * 10 }, { id: params[1] * 10 + 1 }] }
            : pool.query(text, params)),
        // Each claim pauses between its count and its insert, so without the lock every
        // request would count 4 before any of them inserts.
        connect: async () => {
            const client = await pool.connect();
            return {
                query: async (text, params) => {
                    if (/INSERT INTO daily_question_serves/.test(text)) await new Promise((resolve) => setTimeout(resolve, 100));
                    return client.query(text, params);
                },
                on: (event, listener) => client.on(event, listener),
                removeListener: (event, listener) => client.removeListener(event, listener),
                release: (err) => client.release(err),
            };
        },
    };
    await withServer(overlapping, async (get) => {
        const topics = [101, 102, 103, 104, 105, 106, 107, 108];
        const answers = await Promise.all(topics.map((topic) => get(`/api/questions/${topic}`, CONCURRENT.oid)));
        const served = answers.filter((a) => a.status === 200);
        assert.deepEqual(served.map((a) => a.body.length), [1], 'one request gets one question');
        const refused = answers.filter((a) => a.status !== 200);
        assert.equal(refused.length, topics.length - 1);
        for (const answer of refused) assertLimitReached(answer);
    });
    const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM daily_question_serves WHERE user_id = $1', [CONCURRENT.id]);
    assert.equal(rows[0].n, 5);
    assert.equal(pool.idleCount, pool.totalCount, 'every connection was released');
}));

test('a claim that cannot get the lock in time answers 500 and releases its connection', { skip, timeout: 60_000 }, () => withCommittedUser(async (pool) => {
    const holder = await pool.connect();
    const { error } = console;
    console.error = () => {};
    try {
        await holder.query('BEGIN');
        await holder.query('SELECT pg_advisory_xact_lock($1, $2)', [SERVE_LOCK_KEY, CONCURRENT.id]);
        const stubbed = {
            query: async (text, params) => (/topic_questions tq/.test(text) ? { rows: [{ id: 1 }] } : pool.query(text, params)),
            connect: () => pool.connect(),
        };
        await withServer(stubbed, async (get) => {
            const res = await get('/api/questions/101', CONCURRENT.oid);
            assert.deepEqual([res.status, res.body], [500, { error: 'Database query error' }]);
            assert.equal(pool.idleCount, pool.totalCount - 1, 'only the holder is still checked out');
            await holder.query('ROLLBACK');
            assert.equal((await get('/api/questions/101', CONCURRENT.oid)).status, 200);
        });
    } finally {
        console.error = error;
        holder.release();
    }
}));
