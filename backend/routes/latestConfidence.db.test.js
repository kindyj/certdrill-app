const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { databaseTestsSkipped, withRolledBackTransaction } = require('../functions/testDatabase.testutil');
const { listenForFetch } = require('../functions/listenForFetch.testutil');
const makeProfileRouter = require('./profile');
const makeQuestionsRouter = require('./questions');

// The confidence shown for a question is its latest rating, or 0 once it has been
// answered wrong since, until it is rated again (functions/latestConfidence.js). These
// run the real routes against PostgreSQL (see ../functions/testDatabase.testutil.js) and
// are skipped without one.
//
// The learner's zone is 11 hours behind UTC with no daylight saving, and the session's is
// far from both, so a figure counted in UTC days or session days gives other days.

const skip = databaseTestsSkipped();

const ZONE = 'Pacific/Pago_Pago';
const ZONE_OFFSET_HOURS = -11;
const SESSION_TIME_ZONE = 'Asia/Kathmandu';

// A and B are both linked to one subtopic, which holds SHARED (made for A). A also has
// four questions of its own.
const A = 920001, B = 920002;
const SUBTOPIC = 920001;
const [Q1, Q2, Q3, Q4, SHARED] = [920001, 920002, 920003, 920004, 920005];
// Learner ids no other database test uses: some of those commit their rows.
const USER = 970001;
const OID = 'latest-confidence-user';
const OTHER_USER = 970002;
const OTHER_OID = 'latest-confidence-other';

const FIXTURE = `
  INSERT INTO domains (id, name) VALUES (920001, 'lc domain');
  INSERT INTO groups (id, name, domain_id) VALUES (920001, 'lc group', 920001);
  INSERT INTO topics (id, name, group_id, expected_exam_questions) VALUES
    (${A}, 'lc topic A', 920001, 10), (${B}, 'lc topic B', 920001, 10);
  INSERT INTO subtopics (id, name) VALUES (${SUBTOPIC}, 'lc shared');
  INSERT INTO topic_subtopics (topic_id, subtopic_id) VALUES (${A}, ${SUBTOPIC}), (${B}, ${SUBTOPIC});
  INSERT INTO questions (id, question_text, options, correct_answer, topic_id, subtopic_id) VALUES
    (${Q1}, 'lc q1', '[]', 'a', ${A}, NULL),
    (${Q2}, 'lc q2', '[]', 'a', ${A}, NULL),
    (${Q3}, 'lc q3', '[]', 'a', ${A}, NULL),
    (${Q4}, 'lc q4', '[]', 'a', ${A}, NULL),
    (${SHARED}, 'lc shared q', '[]', 'a', ${A}, ${SUBTOPIC});
  INSERT INTO users (id, azure_oid, time_zone) VALUES (${USER}, '${OID}', '${ZONE}');
  INSERT INTO goals (user_id, start_date, goal_date, topic) VALUES
    (${USER}, '2026-01-01', '2027-01-01', ${A}), (${USER}, '2026-01-01', '2027-01-01', ${B});
`;

const HOUR_MS = 3600000;
const DAY_MS = 24 * HOUR_MS;

const LOW = 1, MEDIUM = 2, HIGH = 3;
const RIGHT = { correct: true };
const WRONG = { correct: false };
const rated = (confidence) => ({ correct: true, confidence });

// Outside a transaction a statement that fails undoes only itself. This gives the routes
// the same inside the test's one transaction, by running each statement, one at a time, in
// its own savepoint.
function eachStatementAlone(pool) {
  let previous = Promise.resolve();
  const query = (text, params) => {
    const result = previous.then(async () => {
      await pool.query('SAVEPOINT statement_alone');
      try {
        const answer = await pool.query(text, params);
        await pool.query('RELEASE SAVEPOINT statement_alone');
        return answer;
      } catch (error) {
        await pool.query('ROLLBACK TO SAVEPOINT statement_alone');
        throw error;
      }
    });
    previous = result.catch(() => {});
    return result;
  };
  return { ...pool, query };
}

async function withApp(fn) {
  await withRolledBackTransaction(async (transactionPool) => {
    const pool = eachStatementAlone(transactionPool);
    await pool.query(`SET LOCAL TIME ZONE '${SESSION_TIME_ZONE}'`);
    await pool.query(FIXTURE);
    const { rows: [{ now }] } = await pool.query('SELECT NOW() AS now');
    const localMidnight = Math.floor((now.getTime() + ZONE_OFFSET_HOURS * HOUR_MS) / DAY_MS) * DAY_MS;
    // The learner's date `n` days from their today.
    const day = (n) => new Date(localMidnight + n * DAY_MS).toISOString().slice(0, 10);
    // answered_at holds UTC wall time: the stored value for local time `hhmm` on that date.
    const at = (n, hhmm) => new Date(Date.parse(`${day(n)}T${hhmm}:00Z`) - ZONE_OFFSET_HOURS * HOUR_MS)
      .toISOString().slice(0, 19).replace('T', ' ');

    let signedIn = OID;
    const signInAs = (oid) => { signedIn = oid; };
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.auth = { oid: signedIn }; next(); });
    app.use('/api', makeProfileRouter(pool));
    app.use('/api', makeQuestionsRouter(pool));
    const server = await listenForFetch(app, '127.0.0.1');
    const call = async (path, body) => {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, body === undefined ? {} : {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.ok(res.ok, `${path} answered ${res.status}`);
      return res.json();
    };

    const answer = (question, { correct, confidence = null }, stored, user = USER) => pool.query(
      "INSERT INTO user_answers (user_id, question_id, selected_answer, is_correct, confidence, answered_at) VALUES ($1, $2, 'x', $3, $4, $5)",
      [user, question, correct, confidence, stored]
    );
    // Every place a topic's confidence is shown.
    const shown = async (topic) => {
      const stats = await call('/profile/stats');
      const history = await call('/profile/confidence-history');
      const questions = await call(`/questions/${topic}`);
      const goal = stats.goals.find((g) => g.topic_id === topic);
      const total = stats.topics.find((t) => t.topic_id === topic)?.confidence_total;
      assert.equal(goal.confidence_total, total ?? 0, 'the goal card and the topic card agree');
      return {
        total,
        today: goal.today_confidence,
        chart: (history.topics.find((t) => t.topic_id === topic)?.data ?? []).map((d) => [d.day, d.running_total]),
        previous: Object.fromEntries(questions.map((q) => [q.id, q.last_confidence])),
        questions,
      };
    };
    try {
      await fn({ pool, call, day, at, answer, shown, signInAs });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
}

// One question's attempts, one a day ending yesterday, and the confidence they leave.
for (const [name, attempts, expected] of [
  ['rated High, then answered wrong: 0', [rated(HIGH), WRONG], 0],
  ['rated again after the lapse: the new rating', [rated(HIGH), WRONG, rated(MEDIUM)], MEDIUM],
  ['right but not rated after the lapse: still 0', [rated(HIGH), WRONG, RIGHT], 0],
  ['rated High, then rated Low: Low', [rated(HIGH), rated(LOW)], LOW],
  ['rated High, then right but not rated: still High', [rated(HIGH), RIGHT], HIGH],
  ['answered but never rated: 0', [WRONG, RIGHT], 0],
  ['right but not rated between a High and a wrong answer: 0', [rated(HIGH), RIGHT, WRONG], 0],
  ['right but not rated, then rated Medium: Medium', [RIGHT, rated(MEDIUM)], MEDIUM],
]) {
  test(`latest confidence: ${name}`, { skip }, () => withApp(async ({ at, answer, shown }) => {
    for (const [i, attempt] of attempts.entries()) await answer(Q1, attempt, at(i - attempts.length, '12:00'));
    const { total, previous, chart } = await shown(A);
    assert.equal(total, expected, 'the profile total');
    assert.equal(previous[Q1], expected, "the study list's last_confidence");
    assert.equal(chart.at(-1)?.[1] ?? 0, expected, 'where the chart ends');
  }));
}

test('attempts count in the order they were answered, whatever order they were stored in', { skip }, () => withApp(async ({ at, answer, shown }) => {
  await answer(Q1, WRONG, at(-1, '12:00'));
  await answer(Q1, rated(HIGH), at(-2, '12:00'));
  // Answered at the same moment: the one stored later is the later one.
  await answer(Q2, rated(HIGH), at(-1, '12:00'));
  await answer(Q2, WRONG, at(-1, '12:00'));
  await answer(Q3, WRONG, at(-1, '12:00'));
  await answer(Q3, rated(HIGH), at(-1, '12:00'));
  const { total, previous } = await shown(A);
  assert.equal(total, HIGH);
  assert.deepEqual([previous[Q1], previous[Q2], previous[Q3]], [0, 0, HIGH]);
}));

test('a rating saved through the route after a lapse is the confidence shown', { skip }, () => withApp(async ({ pool, call, at, answer, shown }) => {
  await answer(Q1, rated(HIGH), at(-2, '12:00'));
  await answer(Q1, WRONG, at(-1, '12:00'));
  await call(`/questions/${Q1}`, { answer: 'a', is_correct: true });
  // The column's default is the session's wall time; put the answer at today in UTC, as in production.
  await pool.query("UPDATE user_answers SET answered_at = NOW() AT TIME ZONE 'UTC' WHERE answered_at > $1 AND question_id = $2", [at(-1, '12:00'), Q1]);
  assert.equal((await shown(A)).total, 0, 'right, not rated yet');
  await call(`/confidence/${Q1}`, { confidence: MEDIUM });
  const after = await shown(A);
  assert.deepEqual([after.total, after.today, after.previous[Q1]], [MEDIUM, MEDIUM, MEDIUM]);
}));

test("the chart follows each question day by day in the learner's local days, and falls on the day of a lapse", { skip }, () => withApp(async ({ day, at, answer, shown }) => {
  await answer(Q1, rated(HIGH), at(-5, '12:00'));
  await answer(Q2, rated(MEDIUM), at(-4, '12:00'));
  // 20:00 local is already the next day in UTC.
  await answer(Q1, WRONG, at(-3, '20:00'));
  assert.notEqual(at(-3, '20:00').slice(0, 10), day(-3));
  await answer(Q1, WRONG, at(-2, '12:00'));       // still 0: no change
  await answer(Q3, WRONG, at(-2, '13:00'));       // never rated: no change
  await answer(Q1, rated(HIGH), at(-1, '12:00'));
  await answer(Q2, rated(HIGH), at(-1, '12:00'));
  await answer(Q2, rated(LOW), at(-1, '13:00'));  // the day's last state is the one that counts

  const { chart, total } = await shown(A);
  assert.deepEqual(chart, [[day(-5), 3], [day(-4), 5], [day(-3), 2], [day(-1), 4]]);
  assert.equal(total, 4, 'the chart ends on the profile total');
}));

test("a lapse is measured against the question's confidence from before the chart's window", { skip }, () => withApp(async ({ day, at, answer, shown }) => {
  await answer(Q1, rated(HIGH), at(-60, '12:00'));
  await answer(Q2, rated(HIGH), at(-50, '12:00'));
  await answer(Q2, WRONG, at(-40, '12:00'));
  await answer(Q1, WRONG, at(-1, '12:00'));
  assert.deepEqual((await shown(A)).chart, [[day(-29), 3], [day(-1), 0]]);
}));

test("today's confidence is where today's answers left each question", { skip }, () => withApp(async ({ at, answer, shown }) => {
  await answer(Q1, rated(HIGH), at(0, '00:00'));
  await answer(Q1, WRONG, at(0, '00:01'));
  await answer(Q2, rated(HIGH), at(0, '00:00'));
  await answer(Q2, rated(MEDIUM), at(0, '00:01'));
  await answer(Q3, rated(HIGH), at(-1, '20:00'));   // yesterday, though already today in UTC
  const { today, total } = await shown(A);
  assert.equal(today, MEDIUM);
  assert.equal(total, MEDIUM + HIGH);
}));

test('a lapse on a shared question lowers every topic that serves it, each by that question once', { skip }, () => withApp(async ({ day, at, answer, shown }) => {
  await answer(Q1, rated(MEDIUM), at(-3, '12:00'));
  await answer(SHARED, rated(HIGH), at(-2, '12:00'));
  const before = [await shown(A), await shown(B)];
  assert.deepEqual(before.map((s) => s.total), [5, 3]);

  await answer(SHARED, WRONG, at(-1, '12:00'));
  const [a, b] = [await shown(A), await shown(B)];
  assert.deepEqual([a.total, b.total], [2, 0]);
  assert.deepEqual([a.previous[SHARED], b.previous[SHARED]], [0, 0]);
  assert.deepEqual(a.chart, [[day(-3), 2], [day(-2), 5], [day(-1), 2]]);
  assert.deepEqual(b.chart, [[day(-2), 3], [day(-1), 0]]);
}));

test('the study order does not follow the confidence shown', { skip }, () => withApp(async ({ pool, call, at, answer, shown }) => {
  // Neither has a review schedule, so the tie is broken by the highest rating ever given:
  // Q2 (Medium) before Q1 (High), although Q1 now shows 0.
  await answer(Q1, rated(HIGH), at(-3, '12:00'));
  await answer(Q1, WRONG, at(-2, '12:00'));
  await answer(Q2, rated(MEDIUM), at(-1, '12:00'));
  const position = (questions, id) => questions.findIndex((q) => q.id === id);
  const { questions, previous } = await shown(A);
  assert.deepEqual([previous[Q1], previous[Q2]], [0, MEDIUM]);
  assert.ok(position(questions, Q2) < position(questions, Q1));
  assert.equal('best_confidence' in questions[0], false);

  // A question that is due comes before one that is not, whatever either shows.
  await pool.query(
    `INSERT INTO user_question_srs (user_id, question_id, srs_interval_days, next_review_at, updated_at) VALUES
       ($1, $2, 0, NOW() - INTERVAL '1 day', NOW()), ($1, $3, 3, NOW() + INTERVAL '3 days', NOW())`,
    [USER, Q2, Q1]
  );
  const scheduled = (await shown(A)).questions;
  assert.equal(scheduled.at(-1).id, Q1, 'not due, so last, although it shows 0');

  // Study Everything returns the same value and orders the same way.
  await pool.query('UPDATE questions SET deleted_at = NOW() WHERE id NOT IN ($1, $2) AND deleted_at IS NULL', [Q1, Q2]);
  await pool.query('DELETE FROM user_question_srs WHERE user_id = $1', [USER]);
  const random = await call('/questions/random');
  assert.deepEqual(random.map((q) => [q.id, q.last_confidence]), [[Q2, MEDIUM], [Q1, 0]]);
  assert.equal('best_confidence' in random[0], false);
}));

test('each learner is shown their own confidence in a question', { skip }, () => withApp(async ({ pool, call, at, answer, signInAs }) => {
  await pool.query('INSERT INTO users (id, azure_oid) VALUES ($1, $2)', [OTHER_USER, OTHER_OID]);
  await answer(Q1, rated(HIGH), at(-3, '12:00'));
  await answer(Q2, rated(MEDIUM), at(-3, '12:00'));
  // The other learner's attempts are the later ones.
  await answer(Q1, rated(LOW), at(-2, '12:00'), OTHER_USER);
  await answer(Q2, WRONG, at(-1, '12:00'), OTHER_USER);
  // Study Everything then serves these two questions and no others.
  await pool.query('UPDATE questions SET deleted_at = NOW() WHERE id NOT IN ($1, $2) AND deleted_at IS NULL', [Q1, Q2]);

  for (const [oid, expected] of [[OID, [HIGH, MEDIUM]], [OTHER_OID, [LOW, 0]]]) {
    signInAs(oid);
    for (const path of [`/questions/${A}`, '/questions/random']) {
      const questions = await call(path);
      const previous = Object.fromEntries(questions.map((q) => [q.id, q.last_confidence]));
      assert.deepEqual([previous[Q1], previous[Q2]], expected, `${oid}, ${path}`);
    }
  }
}));
