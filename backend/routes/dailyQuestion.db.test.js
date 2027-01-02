const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { databaseTestsSkipped, withRolledBackTransaction } = require('../functions/testDatabase.testutil');
const { setupDailyQuestion } = require('./dailyQuestion');
const { listenForFetch } = require('../functions/listenForFetch.testutil');

// GET /api/daily-question against PostgreSQL (see ../functions/testDatabase.testutil.js),
// because the choice of question is made in SQL. Each test sets the clock with
// node:test's Date mock, so a "day" passes without waiting for one, and registers
// the route on a fresh app wherever it needs a restart.

const skip = databaseTestsSkipped();
const options = { skip, timeout: 60_000 };

const TOPIC = 910001, OTHER_TOPIC = 910002, RETIRED_TOPIC = 910003;
const LIVE = [910001, 910002, 910003, 910004, 910005, 910006];
const WITHDRAWN = 910011;        // soft-deleted, in a live topic
const IN_RETIRED_TOPIC = 910021; // live, in a soft-deleted topic

const FIXTURE = `
  -- Only this file's questions are live inside the transaction.
  UPDATE questions SET deleted_at = NOW() WHERE deleted_at IS NULL;
  INSERT INTO domains (id, name) VALUES (910001, 'daily domain');
  INSERT INTO groups (id, name, domain_id) VALUES (910001, 'daily group', 910001);
  INSERT INTO topics (id, name, group_id, expected_exam_questions, deleted_at) VALUES
    (${TOPIC},         'daily topic',         910001, 10, NULL),
    (${OTHER_TOPIC},   'daily other topic',   910001, 10, NULL),
    (${RETIRED_TOPIC}, 'daily retired topic', 910001, 10, NOW());
  INSERT INTO questions (id, question_text, options, correct_answer, explanation, incorrect_explanations, topic_id, deleted_at) VALUES
    (910001, 'q1',  '["A","B"]', 'A', 'e1',  '{"B":"no"}', ${TOPIC},         NULL),
    (910002, 'q2',  '["A","B"]', 'A', 'e2',  '{"B":"no"}', ${TOPIC},         NULL),
    (910003, 'q3',  '["A","B"]', 'A', 'e3',  '{"B":"no"}', ${TOPIC},         NULL),
    (910004, 'q4',  '["A","B"]', 'B', 'e4',  '{"A":"no"}', ${OTHER_TOPIC},   NULL),
    (910005, 'q5',  '["A","B"]', 'B', 'e5',  '{"A":"no"}', ${OTHER_TOPIC},   NULL),
    (910006, 'q6',  '["A","B"]', 'B', 'e6',  '{"A":"no"}', ${OTHER_TOPIC},   NULL),
    (910011, 'q11', '["A","B"]', 'A', 'e11', '{"B":"no"}', ${TOPIC},         NOW()),
    (910021, 'q21', '["A","B"]', 'A', 'e21', '{"B":"no"}', ${RETIRED_TOPIC}, NULL);
`;

// Thirty consecutive UTC dates.
const DATES = Array.from({ length: 30 }, (_, i) => new Date(Date.UTC(2026, 2, 1 + i)).toISOString().slice(0, 10));
const noon = (date) => `${date}T12:00:00.000Z`;

// The ranking is the route's query that orders the bank; the re-read looks up one id.
const isRanking = (text) => /ORDER BY/i.test(text);

// Runs `fn` against the real route on a pool whose work is rolled back.
//   db        the transaction itself, for the test's own changes
//   pool      what the route gets: it counts rankings and re-reads, and while
//             `pool.holding` is set each ranking waits in `pool.held` for the test
//             to `release()` or `fail(err)` it
//   start()   registers the route on a fresh app, as a restart would, and returns
//             { send(), get(instant), idAt(instant) }
//   arrivals  how many requests have reached the apps
//   waitFor   resolves once a condition holds
async function withApp(t, fn) {
    await withRolledBackTransaction(async (db) => {
        await db.query(FIXTURE);
        const pool = {
            rankings: 0,
            rereads: 0,
            holding: false,
            held: [],
            async query(text, params) {
                if (isRanking(text)) {
                    pool.rankings += 1;
                    if (pool.holding) {
                        await new Promise((resolve, reject) => pool.held.push({ release: resolve, fail: reject }));
                    }
                    return db.query(text, params);
                }
                const result = await db.query(text, params);
                pool.rereads += 1;
                return result;
            },
        };
        t.mock.timers.enable({ apis: ['Date'] });
        const servers = [];
        let arrivals = 0;
        const start = async () => {
            const app = express();
            app.use((_req, _res, next) => { arrivals += 1; next(); });
            setupDailyQuestion(app, pool);
            const server = await listenForFetch(app, '127.0.0.1');
            servers.push(server);
            const url = `http://127.0.0.1:${server.address().port}/api/daily-question`;
            const send = async () => {
                const res = await fetch(url);
                return { status: res.status, body: await res.json() };
            };
            const get = (instant) => {
                t.mock.timers.setTime(new Date(instant).getTime());
                return send();
            };
            const idAt = async (instant) => {
                const res = await get(instant);
                assert.equal(res.status, 200);
                return res.body?.id ?? null;
            };
            return { send, get, idAt };
        };
        // performance.now(), because the Date mock stops Date.now().
        const waitFor = async (condition) => {
            const deadline = performance.now() + 10_000;
            while (!condition()) {
                if (performance.now() > deadline) throw new Error('waitFor: condition not met within 10 s');
                await new Promise((resolve) => setImmediate(resolve));
            }
        };
        try {
            await fn({ db, pool, start, arrivals: () => arrivals, waitFor });
        } finally {
            // A failed assertion can leave rankings held; let them finish so the
            // servers can close.
            pool.holding = false;
            for (const held of pool.held) held.release();
            await Promise.all(servers.map((s) => new Promise((resolve) => s.close(resolve))));
        }
    });
}

const setDeleted = (db, table, id, deleted) =>
    db.query(`UPDATE ${table} SET deleted_at = ${deleted ? 'NOW()' : 'NULL'} WHERE id = $1`, [id]);

const topicOf = async (db, id) => (await db.query('SELECT topic_id FROM questions WHERE id = $1', [id])).rows[0].topic_id;

test('daily question: the same question all UTC day, whatever the local time zone', options, (t) => withApp(t, async ({ start }) => {
    const zone = process.env.TZ;
    process.env.TZ = 'Pacific/Kiritimati'; // UTC+14, so the local date changes at 10:00 UTC
    try {
        const app = await start();
        const first = await app.idAt('2026-03-10T00:00:00.000Z');
        assert.ok(LIVE.includes(first));
        for (const instant of ['2026-03-10T09:59:59.999Z', '2026-03-10T10:00:00.000Z', '2026-03-10T17:45:00.000Z', '2026-03-10T23:59:59.999Z']) {
            assert.equal(await app.idAt(instant), first, instant);
        }
        const next = await app.idAt('2026-03-11T00:00:00.000Z');
        assert.notEqual(next, first, 'these two dates give different questions, so the checks above can tell the dates apart');
        assert.equal(await app.idAt('2026-03-11T23:59:59.999Z'), next);
    } finally {
        if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone;
    }
}));

test('daily question: over thirty dates every live question has a day, and nothing else does', options, (t) => withApp(t, async ({ start }) => {
    const app = await start();
    const ids = [];
    for (const date of DATES) ids.push(await app.idAt(noon(date)));
    assert.deepEqual([...new Set(ids)].sort((a, b) => a - b), LIVE);
}));

test('daily question: a withdrawn question is not served, even on a date it would be the pick', options, (t) => withApp(t, async ({ db, start }) => {
    const app = await start();
    await setDeleted(db, 'questions', WITHDRAWN, false);
    const itsDates = [];
    for (const date of DATES) if (await app.idAt(noon(date)) === WITHDRAWN) itsDates.push(date);
    assert.ok(itsDates.length > 0, 'once restored, the question is the pick on some of these dates');

    await setDeleted(db, 'questions', WITHDRAWN, true);
    const restarted = await start();
    for (const date of itsDates) assert.ok(LIVE.includes(await restarted.idAt(noon(date))), date);
}));

test('daily question: a question in a withdrawn topic is not served, even on a date it would be the pick', options, (t) => withApp(t, async ({ db, start }) => {
    const app = await start();
    await setDeleted(db, 'topics', RETIRED_TOPIC, false);
    const itsDates = [];
    for (const date of DATES) if (await app.idAt(noon(date)) === IN_RETIRED_TOPIC) itsDates.push(date);
    assert.ok(itsDates.length > 0, 'once the topic is restored, its question is the pick on some of these dates');

    await setDeleted(db, 'topics', RETIRED_TOPIC, true);
    const restarted = await start();
    for (const date of itsDates) assert.ok(LIVE.includes(await restarted.idAt(noon(date))), date);
}));

test('daily question: withdrawing it moves everyone to the next question, which stays even if the first is restored', options, (t) => withApp(t, async ({ db, start }) => {
    const date = '2026-03-10';
    const app = await start();
    const first = await app.idAt(`${date}T01:00:00.000Z`);

    await setDeleted(db, 'questions', first, true);
    const next = await app.idAt(`${date}T03:00:01.000Z`);
    assert.ok(LIVE.includes(next) && next !== first, `next ${next}`);
    assert.equal(await app.idAt(`${date}T12:00:00.000Z`), next);

    await setDeleted(db, 'questions', first, false);
    assert.equal(await app.idAt(`${date}T23:00:00.000Z`), next, 'the restored question does not come back the same day');

    // A restart ranks the unchanged bank again, which gives the first question.
    assert.equal(await (await start()).idAt(`${date}T23:30:00.000Z`), first);
}));

test('daily question: withdrawing the topic of the day\'s question moves everyone to a question in a live topic', options, (t) => withApp(t, async ({ db, start }) => {
    const date = '2026-03-10';
    const app = await start();
    const first = await app.idAt(`${date}T01:00:00.000Z`);
    const firstTopic = await topicOf(db, first);

    await setDeleted(db, 'topics', firstTopic, true);
    const next = await app.idAt(`${date}T04:00:00.000Z`);
    assert.ok(LIVE.includes(next), `next ${next}`);
    assert.notEqual(await topicOf(db, next), firstTopic);
}));

test('daily question: after a restart an unchanged bank gives the same pick, and withdrawing any other question does not change it', options, (t) => withApp(t, async ({ db, start }) => {
    for (const date of DATES.slice(0, 5)) {
        const first = await (await start()).idAt(noon(date));
        assert.equal(await (await start()).idAt(noon(date)), first, `${date}: restart`);
        for (const other of LIVE.filter((id) => id !== first)) {
            await setDeleted(db, 'questions', other, true);
            assert.equal(await (await start()).idAt(noon(date)), first, `${date}: restart without ${other}`);
            await setDeleted(db, 'questions', other, false);
        }
    }
}));

test('daily question: questions added during the day leave the pick in place; a restart can only move it to one of them', options, (t) => withApp(t, async ({ db, start }) => {
    const date = '2026-03-11';
    const running = await start();
    const first = await running.idAt(`${date}T08:00:00.000Z`);
    // Add newer questions (ids above every other, as the sequence would give)
    // until a freshly started app picks differently.
    let added = null;
    let fresh = first;
    for (let i = 1; fresh === first; i += 1) {
        assert.ok(i <= 200, 'one of 200 added questions ranks first for the date');
        added = 910100 + i;
        await db.query(
            `INSERT INTO questions (id, question_text, options, correct_answer, topic_id) VALUES ($1, 'new', '["A","B"]', 'A', ${TOPIC})`,
            [added],
        );
        assert.equal(await running.idAt(`${date}T09:00:00.000Z`), first, `running app after addition ${i}`);
        fresh = await (await start()).idAt(`${date}T09:00:00.000Z`);
    }
    assert.equal(fresh, added, 'only the question just added can take the place of the pick');
    assert.equal(await running.idAt(`${date}T23:00:00.000Z`), first);
}));

test('daily question: concurrent requests share one ranking, at a new date and just after the pick is withdrawn', options, (t) => withApp(t, async ({ db, pool, start, arrivals, waitFor }) => {
    const N = 10;
    const app = await start();
    t.mock.timers.setTime(Date.parse('2026-03-10T00:00:00.000Z'));
    pool.holding = true;

    const before = arrivals();
    const burst = Array.from({ length: N }, () => app.send());
    await waitFor(() => arrivals() >= before + N);
    assert.equal(pool.held.length, 1);
    pool.held[0].release();
    const results = await Promise.all(burst);
    const first = results[0].body.id;
    assert.ok(LIVE.includes(first));
    for (const r of results) assert.deepEqual([r.status, r.body.id], [200, first]);
    assert.equal(pool.rankings, 1);

    await setDeleted(db, 'questions', first, true);
    const rereads = pool.rereads;
    const burst2 = Array.from({ length: N }, () => app.send());
    await waitFor(() => pool.rereads >= rereads + N);
    assert.equal(pool.held.length, 2);
    pool.held[1].release();
    const results2 = await Promise.all(burst2);
    const next = results2[0].body.id;
    assert.ok(LIVE.includes(next) && next !== first, `next ${next}`);
    for (const r of results2) assert.deepEqual([r.status, r.body.id], [200, next]);
    assert.equal(pool.rankings, 2);
}));

test('daily question: a failed ranking answers every waiting request with an error and is not remembered', options, (t) => withApp(t, async ({ pool, start, arrivals, waitFor }) => {
    const N = 5;
    const logged = t.mock.method(console, 'error', () => {});
    const app = await start();
    t.mock.timers.setTime(Date.parse('2026-03-10T00:00:00.000Z'));
    pool.holding = true;

    const before = arrivals();
    const burst = Array.from({ length: N }, () => app.send());
    await waitFor(() => arrivals() >= before + N);
    assert.equal(pool.held.length, 1);
    pool.held[0].fail(new Error('connection lost'));
    for (const r of await Promise.all(burst)) assert.equal(r.status, 500);
    assert.equal(logged.mock.callCount(), N);

    pool.holding = false;
    const after = await app.send();
    assert.equal(after.status, 200);
    assert.ok(LIVE.includes(after.body.id));
    assert.equal(pool.rankings, 2);
}));

test('daily question: a ranking for the new date is shared even while the previous date\'s is still running', options, (t) => withApp(t, async ({ pool, start, arrivals, waitFor }) => {
    const app = await start();
    pool.holding = true;
    t.mock.timers.setTime(Date.parse('2026-03-10T23:59:59.999Z'));
    const late = app.send();
    await waitFor(() => pool.held.length === 1);
    t.mock.timers.setTime(Date.parse('2026-03-11T00:00:00.000Z'));
    const early = app.send();
    await waitFor(() => pool.held.length === 2);

    pool.held[0].release();
    assert.equal((await late).status, 200);
    const before = arrivals();
    const another = app.send();
    await waitFor(() => arrivals() > before);
    assert.equal(pool.held.length, 2, 'the request joins the ranking for its own date');

    pool.held[1].release();
    const [a, b] = await Promise.all([early, another]);
    assert.deepEqual([a.status, b.status], [200, 200]);
    assert.equal(a.body.id, b.body.id);
    assert.equal(pool.rankings, 2);
}));

test('daily question: null when no live question is in a live topic, and the next request asks again', options, (t) => withApp(t, async ({ db, start }) => {
    await db.query('UPDATE questions SET deleted_at = NOW() WHERE id <> $1', [IN_RETIRED_TOPIC]);
    const app = await start();
    assert.deepEqual(await app.get(noon('2026-03-10')), { status: 200, body: null });
    await setDeleted(db, 'questions', IN_RETIRED_TOPIC, true);
    assert.deepEqual(await app.get('2026-03-10T12:30:00.000Z'), { status: 200, body: null });

    await setDeleted(db, 'questions', LIVE[0], false);
    assert.equal(await app.idAt('2026-03-10T13:00:00.000Z'), LIVE[0]);
}));

test('daily question: the response carries the fields the homepage reads', options, (t) => withApp(t, async ({ start }) => {
    const app = await start();
    for (const instant of [noon('2026-03-10'), '2026-03-10T13:00:00.000Z']) { // ranked, then re-read
        const { body } = await app.get(instant);
        assert.deepEqual(Object.keys(body).sort(), [
            'correct_answer', 'difficulty', 'docs_url', 'domain_name', 'explanation', 'group_name',
            'id', 'importance', 'incorrect_explanations', 'options', 'question_text', 'topic_name',
        ]);
        assert.deepEqual(body.options, ['A', 'B']);
        assert.equal(typeof body.incorrect_explanations, 'object');
        assert.equal(body.domain_name, 'daily domain');
        assert.equal(body.group_name, 'daily group');
        assert.ok(['daily topic', 'daily other topic'].includes(body.topic_name));
    }
}));
