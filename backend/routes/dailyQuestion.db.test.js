const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { databaseTestsSkipped, withRolledBackTransaction } = require('../functions/testDatabase.testutil');
const { setupDailyQuestion } = require('./dailyQuestion');

// GET /api/daily-question against PostgreSQL (see ../functions/testDatabase.testutil.js),
// because the choice of question is made in SQL. Each test sets the clock with
// node:test's Date mock, so a "day" passes without waiting for one.

const skip = databaseTestsSkipped();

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

// Runs `fn` against the real route on a pool whose work is rolled back.
// `idAt(instant)` is the id the endpoint serves at that instant (null for none).
async function withApp(t, fn) {
    await withRolledBackTransaction(async (pool) => {
        await pool.query(FIXTURE);
        const app = express();
        setupDailyQuestion(app, pool);
        const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
        const url = `http://127.0.0.1:${server.address().port}/api/daily-question`;
        t.mock.timers.enable({ apis: ['Date'] });
        const get = async (instant) => {
            t.mock.timers.setTime(new Date(instant).getTime());
            const res = await fetch(url);
            assert.equal(res.status, 200);
            return res.json();
        };
        const idAt = async (instant) => (await get(instant))?.id ?? null;
        try {
            await fn({ pool, get, idAt });
        } finally {
            await new Promise((resolve) => server.close(resolve));
        }
    });
}

const setDeleted = (pool, table, id, deleted) =>
    pool.query(`UPDATE ${table} SET deleted_at = ${deleted ? 'NOW()' : 'NULL'} WHERE id = $1`, [id]);

test('daily question: the same question all UTC day, whatever the local time zone', { skip }, (t) => withApp(t, async ({ idAt }) => {
    const zone = process.env.TZ;
    process.env.TZ = 'Pacific/Kiritimati'; // UTC+14, so the local date changes at 10:00 UTC
    try {
        const first = await idAt('2026-03-10T00:00:00.000Z');
        assert.ok(LIVE.includes(first));
        for (const instant of ['2026-03-10T09:59:59.999Z', '2026-03-10T10:00:00.000Z', '2026-03-10T17:45:00.000Z', '2026-03-10T23:59:59.999Z']) {
            assert.equal(await idAt(instant), first, instant);
        }
        const next = await idAt('2026-03-11T00:00:00.000Z');
        assert.notEqual(next, first, 'these two dates give different questions, so the checks above can tell the dates apart');
        assert.equal(await idAt('2026-03-11T23:59:59.999Z'), next);
    } finally {
        if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone;
    }
}));

test('daily question: over thirty dates every live question has a day, and nothing else does', { skip }, (t) => withApp(t, async ({ idAt }) => {
    const ids = [];
    for (const date of DATES) ids.push(await idAt(noon(date)));
    assert.deepEqual([...new Set(ids)].sort((a, b) => a - b), LIVE);
}));

test('daily question: a withdrawn question is not served, even on a date it would be the pick', { skip }, (t) => withApp(t, async ({ pool, idAt }) => {
    await setDeleted(pool, 'questions', WITHDRAWN, false);
    const itsDates = [];
    for (const date of DATES) if (await idAt(noon(date)) === WITHDRAWN) itsDates.push(date);
    assert.ok(itsDates.length > 0, 'once restored, the question is the pick on some of these dates');

    await setDeleted(pool, 'questions', WITHDRAWN, true);
    for (const date of itsDates) assert.ok(LIVE.includes(await idAt(noon(date))), date);
}));

test('daily question: a question in a withdrawn topic is not served, even on a date it would be the pick', { skip }, (t) => withApp(t, async ({ pool, idAt }) => {
    await setDeleted(pool, 'topics', RETIRED_TOPIC, false);
    const itsDates = [];
    for (const date of DATES) if (await idAt(noon(date)) === IN_RETIRED_TOPIC) itsDates.push(date);
    assert.ok(itsDates.length > 0, 'once the topic is restored, its question is the pick on some of these dates');

    await setDeleted(pool, 'topics', RETIRED_TOPIC, true);
    for (const date of itsDates) assert.ok(LIVE.includes(await idAt(noon(date))), date);
}));

test('daily question: withdrawing it during the day moves everyone to another live question; withdrawing another changes nothing', { skip }, (t) => withApp(t, async ({ pool, idAt }) => {
    const date = '2026-03-10';
    const first = await idAt(`${date}T01:00:00.000Z`);

    const other = LIVE.find((id) => id !== first);
    await setDeleted(pool, 'questions', other, true);
    assert.equal(await idAt(`${date}T02:00:00.000Z`), first);

    await setDeleted(pool, 'questions', first, true);
    const replacement = await idAt(`${date}T03:00:01.000Z`);
    assert.ok(LIVE.includes(replacement) && ![first, other].includes(replacement), `replacement ${replacement}`);
    assert.equal(await idAt(`${date}T23:00:00.000Z`), replacement);

    // The order comes from the date and the ids alone, so restoring it restores it.
    await setDeleted(pool, 'questions', first, false);
    assert.equal(await idAt(`${date}T23:30:00.000Z`), first);
}));

test('daily question: questions added during the day leave it in place unless one ranks first for the date', { skip }, (t) => withApp(t, async ({ pool, idAt }) => {
    // Ids above every existing one, as the sequence would give. On this date the
    // first seven rank below the day's question and the eighth ranks first.
    const add = (id) => pool.query(
        `INSERT INTO questions (id, question_text, options, correct_answer, topic_id) VALUES ($1, 'new', '["A","B"]', 'A', ${TOPIC})`,
        [id],
    );
    const date = '2026-03-11';
    const first = await idAt(`${date}T08:00:00.000Z`);
    for (let i = 1; i <= 7; i += 1) {
        await add(910100 + i);
        assert.equal(await idAt(`${date}T${String(8 + i).padStart(2, '0')}:00:00.000Z`), first, `after addition ${i}`);
    }
    await add(910108);
    assert.equal(await idAt(`${date}T16:00:00.000Z`), 910108);

    await setDeleted(pool, 'questions', 910108, true);
    assert.equal(await idAt(`${date}T17:00:00.000Z`), first);
}));

test('daily question: null when no live question is in a live topic', { skip }, (t) => withApp(t, async ({ pool, get }) => {
    await pool.query('UPDATE questions SET deleted_at = NOW() WHERE id <> $1', [IN_RETIRED_TOPIC]);
    assert.equal(await get(noon('2026-03-10')), null);
    await setDeleted(pool, 'questions', IN_RETIRED_TOPIC, true);
    assert.equal(await get(noon('2026-03-10')), null);
}));

test('daily question: the response carries the fields the homepage reads', { skip }, (t) => withApp(t, async ({ get }) => {
    const body = await get(noon('2026-03-10'));
    assert.deepEqual(Object.keys(body).sort(), [
        'correct_answer', 'difficulty', 'docs_url', 'domain_name', 'explanation', 'generation_paused', 'group_name',
        'id', 'importance', 'incorrect_explanations', 'options', 'question_text', 'topic_name',
    ]);
    assert.deepEqual(body.options, ['A', 'B']);
    assert.equal(typeof body.incorrect_explanations, 'object');
    assert.equal(body.domain_name, 'daily domain');
    assert.equal(body.group_name, 'daily group');
    assert.ok(['daily topic', 'daily other topic'].includes(body.topic_name));
}));
