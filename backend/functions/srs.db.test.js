const { test } = require('node:test');
const assert = require('node:assert/strict');
const { databaseTestsSkipped, withRolledBackTransaction } = require('./testDatabase.testutil');
const { scheduleOnAnswer, scheduleOnConfidence, SRS_CAP_DAYS } = require('./srs');

// The rows the scheduler writes, on PostgreSQL (see testDatabase.testutil.js);
// skipped without one.

const skip = databaseTestsSkipped();

const USER = 900101;
const QUESTION = 900101;

const FIXTURE = `
  INSERT INTO domains (id, name) VALUES (900101, 'dbtest srs domain');
  INSERT INTO groups (id, name, domain_id) VALUES (900101, 'dbtest srs group', 900101);
  INSERT INTO topics (id, name, group_id, expected_exam_questions) VALUES (900101, 'dbtest srs topic', 900101, 10);
  INSERT INTO questions (id, question_text, options, correct_answer, topic_id)
    VALUES (${QUESTION}, 'q', '[]', 'a', 900101);
  INSERT INTO users (id, azure_oid) VALUES (${USER}, 'dbtest-srs-learner');
`;

const withSchedule = (fn) => withRolledBackTransaction(async (pool) => {
  await pool.query(FIXTURE);
  await fn(pool);
});

// An existing schedule, due well in the past and last written then, so that a
// statement that rewrites it shows.
const existingRow = (pool, intervalDays) => pool.query(
  `INSERT INTO user_question_srs (user_id, question_id, srs_interval_days, next_review_at, updated_at)
   VALUES ($1, $2, $3, '2026-01-02 03:04:05+00', '2026-01-01 03:04:05+00')`,
  [USER, QUESTION, intervalDays]
);

// NOW() is the same throughout a transaction, so days_ahead is the interval the
// statement added. The tolerance covers a session zone with summer time.
async function assertScheduled(pool, intervalDays) {
  const { rows } = await pool.query(
    `SELECT srs_interval_days,
            (EXTRACT(EPOCH FROM (next_review_at - NOW())) / 86400)::float8 AS days_ahead,
            updated_at = NOW() AS written_now
       FROM user_question_srs WHERE user_id = $1 AND question_id = $2`,
    [USER, QUESTION]
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].srs_interval_days, intervalDays);
  assert.ok(Math.abs(rows[0].days_ahead - intervalDays) < 0.05,
    `next review is ${rows[0].days_ahead} days ahead, expected ${intervalDays}`);
  assert.equal(rows[0].written_now, true);
}

for (const [label, confidence, days] of [['Low', 1, 1], ['Medium', 2, 3], ['High', 3, 7]]) {
  test(`a ${label} rating on an unscheduled question is due in ${days} day(s)`, { skip }, () =>
    withSchedule(async (pool) => {
      await scheduleOnConfidence(pool, USER, QUESTION, confidence);
      await assertScheduled(pool, days);
    }));
}

test('a second High rating doubles the interval', { skip }, () =>
  withSchedule(async (pool) => {
    await scheduleOnConfidence(pool, USER, QUESTION, 3);
    await scheduleOnConfidence(pool, USER, QUESTION, 3);
    await assertScheduled(pool, 14);
  }));

test('a High rating on an interval below 7 days starts at 7', { skip }, () =>
  withSchedule(async (pool) => {
    await existingRow(pool, 3);
    await scheduleOnConfidence(pool, USER, QUESTION, 3);
    await assertScheduled(pool, 7);
  }));

test('a High rating does not take the interval past the cap', { skip }, () =>
  withSchedule(async (pool) => {
    await existingRow(pool, 100);
    await scheduleOnConfidence(pool, USER, QUESTION, 3);
    await assertScheduled(pool, SRS_CAP_DAYS);
    await scheduleOnConfidence(pool, USER, QUESTION, 3);
    await assertScheduled(pool, SRS_CAP_DAYS);
  }));

test('a right answer not yet rated seeds an unscheduled question at 3 days', { skip }, () =>
  withSchedule(async (pool) => {
    await scheduleOnAnswer(pool, USER, QUESTION, true);
    await assertScheduled(pool, 3);
  }));

test('a right answer not yet rated leaves an existing schedule as it was', { skip }, () =>
  withSchedule(async (pool) => {
    await existingRow(pool, 28);
    const read = async () => (await pool.query(
      'SELECT * FROM user_question_srs WHERE user_id = $1 AND question_id = $2', [USER, QUESTION]
    )).rows;
    const before = await read();
    await scheduleOnAnswer(pool, USER, QUESTION, true);
    assert.deepEqual(await read(), before);
  }));

test('a wrong answer on an unscheduled question is due now', { skip }, () =>
  withSchedule(async (pool) => {
    await scheduleOnAnswer(pool, USER, QUESTION, false);
    await assertScheduled(pool, 0);
  }));

test('a wrong answer makes a mature schedule due now', { skip }, () =>
  withSchedule(async (pool) => {
    await existingRow(pool, 90);
    await scheduleOnAnswer(pool, USER, QUESTION, false);
    await assertScheduled(pool, 0);
  }));
