const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { databaseTestsSkipped, withRolledBackTransaction } = require('../functions/testDatabase.testutil');
const makeProfileRouter = require('./profile');
const makeMeRouter = require('./me');
const { listenForFetch } = require('../functions/listenForFetch.testutil');

// The Profile page's days are the user's local days, in the time zone saved on the
// user, and UTC days for a user with none saved. These run the real routes against
// PostgreSQL (see ../functions/testDatabase.testutil.js) and are skipped without one.
//
// The session time zone is set to one far from UTC, so a query that fell back on it
// (CURRENT_DATE, a cast to timestamptz) gives different days from the ones expected.
//
// NOW() is fixed for the whole transaction, so "today" cannot move during a test.
// The two fixed-offset zones sit on either side of UTC far enough that, whatever
// the time of day, at least one of them has a different date from UTC; a test that
// checks "today" for both therefore fails at any hour if "today" is taken in UTC.

const skip = databaseTestsSkipped();

const WEST = { zone: 'Pacific/Pago_Pago', offsetHours: -11 };   // no daylight saving
const EAST = { zone: 'Pacific/Kiritimati', offsetHours: 14 };   // no daylight saving
const SESSION_TIME_ZONE = 'Asia/Kathmandu';                     // UTC+05:45

const TOPIC = 910001;
const Q = [910001, 910002, 910003, 910004];

const FIXTURE = `
  INSERT INTO domains (id, name) VALUES (910001, 'tz domain');
  INSERT INTO groups (id, name, domain_id) VALUES (910001, 'tz group', 910001);
  INSERT INTO topics (id, name, group_id, expected_exam_questions) VALUES (${TOPIC}, 'tz topic', 910001, 10);
  INSERT INTO questions (id, question_text, options, correct_answer, topic_id) VALUES
    (${Q[0]}, 'tz q1', '[]', 'a1', ${TOPIC}),
    (${Q[1]}, 'tz q2', '[]', 'a2', ${TOPIC}),
    (${Q[2]}, 'tz q3', '[]', 'a3', ${TOPIC}),
    (${Q[3]}, 'tz q4', '[]', 'a4', ${TOPIC});
`;

const DAY_MS = 86400000;
const HOUR_MS = 3600000;
const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
// The date at the instant `now` in a zone a fixed number of hours from UTC.
const dateAt = (now, offsetHours) => new Date(now.getTime() + offsetHours * HOUR_MS).toISOString().slice(0, 10);
// answered_at stores UTC wall-clock time: the stored value for local time `hhmm` on
// `day` in a zone a fixed number of hours from UTC.
const storedUtc = (day, hhmm, offsetHours) =>
  new Date(Date.parse(`${day}T${hhmm}:00Z`) - offsetHours * HOUR_MS).toISOString().slice(0, 19).replace('T', ' ');

async function withApp(fn) {
  await withRolledBackTransaction(async (pool) => {
    await pool.query(`SET LOCAL TIME ZONE '${SESSION_TIME_ZONE}'`);
    await pool.query(FIXTURE);
    const { rows: [{ now }] } = await pool.query('SELECT NOW() AS now');
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.auth = { oid: req.headers['x-oid'] }; next(); });
    app.use('/api', makeProfileRouter(pool));
    app.use('/api', makeMeRouter(pool));
    const server = await listenForFetch(app, '127.0.0.1');
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, path, oid, body) => {
      const res = await fetch(base + path, {
        method,
        headers: { 'x-oid': oid, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, body: await res.json() };
    };
    try {
      await fn({
        pool,
        now,
        get: (path, oid) => call('GET', path, oid),
        put: (path, oid, body) => call('PUT', path, oid, body),
      });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
}

let nextUserId = 910001;
// A user with a goal on the topic (today's confidence is reported on the goal).
async function addUser(pool, timeZone) {
  const id = nextUserId++;
  const oid = `tz-user-${id}`;
  await pool.query('INSERT INTO users (id, azure_oid, time_zone) VALUES ($1, $2, $3)', [id, oid, timeZone]);
  await pool.query("INSERT INTO goals (user_id, start_date, goal_date, topic) VALUES ($1, '2026-01-01', '2027-01-01', $2)", [id, TOPIC]);
  return { id, oid };
}

async function answer(pool, userId, { question, correct, confidence = null, at }) {
  await pool.query(
    "INSERT INTO user_answers (user_id, question_id, selected_answer, is_correct, confidence, answered_at) VALUES ($1, $2, 'x', $3, $4, $5)",
    [userId, question, correct, confidence, at]
  );
}

async function profile(get, oid) {
  const stats = await get('/api/profile/stats', oid);
  assert.equal(stats.status, 200);
  const history = await get('/api/profile/confidence-history', oid);
  assert.equal(history.status, 200);
  const topic = history.body.topics.find((t) => t.topic_id === TOPIC);
  return {
    studyDays: Number(stats.body.stats.study_days),
    currentStreak: stats.body.stats.current_streak,
    longestStreak: stats.body.stats.longest_streak,
    todayConfidence: stats.body.goals.find((g) => g.topic_id === TOPIC).today_confidence,
    window: history.body.window,
    accuracy: topic ? topic.accuracy : [],
    confidence: topic ? topic.data : [],
  };
}

// The same answers for a user on either side of UTC, placed in local time:
//   q1 today, at an hour whose UTC date is not today (west: evening, east: morning)
//   q2 yesterday at that same hour, and q3 yesterday at an hour whose UTC date is yesterday
//   q4 thirty days ago, before the chart's window, so it is folded into the window's first day
// Users on the other side of UTC are saved just before and just after this one, so a
// query that read any zone but the caller's would count other days.
async function localDayScenario(side, otherSide, { otherDateHour, sameDateHour }) {
  await withApp(async ({ pool, now, get }) => {
    await addUser(pool, otherSide.zone);
    const user = await addUser(pool, side.zone);
    await addUser(pool, otherSide.zone);
    const today = dateAt(now, side.offsetHours);
    const at = (day, hhmm) => storedUtc(day, hhmm, side.offsetHours);
    await answer(pool, user.id, { question: Q[0], correct: true, confidence: 3, at: at(today, otherDateHour) });
    await answer(pool, user.id, { question: Q[1], correct: true, confidence: 2, at: at(addDays(today, -1), otherDateHour) });
    await answer(pool, user.id, { question: Q[2], correct: false, at: at(addDays(today, -1), sameDateHour) });
    await answer(pool, user.id, { question: Q[3], correct: true, confidence: 1, at: at(addDays(today, -30), sameDateHour) });

    // The answer counted as today really is stored under another UTC date.
    assert.notEqual(at(today, otherDateHour).slice(0, 10), today);

    const p = await profile(get, user.oid);
    assert.equal(p.studyDays, 3, 'study days: 30 days ago, yesterday, today');
    assert.equal(p.currentStreak, 2, 'current streak: yesterday and today');
    assert.equal(p.longestStreak, 2);
    assert.equal(p.todayConfidence, 3, "today's confidence includes the answer given today, local time");
    assert.deepEqual(p.window, { start: addDays(today, -29), end: today });
    assert.deepEqual(p.accuracy, [
      { day: addDays(today, -29), answered: 1, correct: 1 },
      { day: addDays(today, -1), answered: 2, correct: 1 },
      { day: today, answered: 1, correct: 1 },
    ]);
    assert.deepEqual(p.confidence, [
      { day: addDays(today, -29), running_total: 1 },
      { day: addDays(today, -1), running_total: 3 },
      { day: today, running_total: 6 },
    ]);
  });
}

test('west of UTC: an evening answer, already tomorrow in UTC, counts toward the local today', { skip }, () =>
  localDayScenario(WEST, EAST, { otherDateHour: '20:00', sameDateHour: '09:00' }));

test('east of UTC: a morning answer, still yesterday in UTC, counts toward the local today', { skip }, () =>
  localDayScenario(EAST, WEST, { otherDateHour: '06:00', sameDateHour: '18:00' }));

test('the streak is current through the local yesterday and not the day before', { skip }, () => withApp(async ({ pool, now, get }) => {
  const west = await addUser(pool, WEST.zone);
  const westToday = dateAt(now, WEST.offsetHours);
  for (const n of [-2, -1]) {
    await answer(pool, west.id, { question: Q[0], correct: true, at: storedUtc(addDays(westToday, n), '09:00', WEST.offsetHours) });
  }
  const east = await addUser(pool, EAST.zone);
  const eastToday = dateAt(now, EAST.offsetHours);
  for (const n of [-3, -2]) {
    await answer(pool, east.id, { question: Q[0], correct: true, at: storedUtc(addDays(eastToday, n), '18:00', EAST.offsetHours) });
  }

  const w = await profile(get, west.oid);
  assert.equal(w.currentStreak, 2, 'a run ending yesterday is still current');
  assert.equal(w.longestStreak, 2);
  const e = await profile(get, east.oid);
  assert.equal(e.currentStreak, 0, 'a run ending the day before yesterday is not');
  assert.equal(e.longestStreak, 2);
}));

test('a daylight-saving change inside a streak leaves the local days consecutive', { skip }, () => withApp(async ({ pool, get }) => {
  // New York leaves daylight saving at 02:00 on 2026-11-01. The stored values are UTC.
  const user = await addUser(pool, 'America/New_York');
  const stored = [
    '2026-10-30 04:15:00',   // 2026-10-30 00:15 EDT
    '2026-10-31 04:15:00',   // 2026-10-31 00:15 EDT
    '2026-11-01 04:15:00',   // 2026-11-01 00:15 EDT
    '2026-11-02 04:45:00',   // 2026-11-01 23:45 EST
    '2026-11-03 04:45:00',   // 2026-11-02 23:45 EST
  ];
  for (const at of stored) await answer(pool, user.id, { question: Q[0], correct: true, at });

  // Four local days in a row. UTC days, or either fixed offset, would give five.
  const p = await profile(get, user.oid);
  assert.equal(p.studyDays, 4);
  assert.equal(p.longestStreak, 4);
  assert.equal(p.currentStreak, 0);
}));

test('a user with no saved time zone has UTC days', { skip }, () => withApp(async ({ pool, now, get }) => {
  const user = await addUser(pool, null);
  const today = dateAt(now, 0);
  await answer(pool, user.id, { question: Q[0], correct: true, confidence: 3, at: `${today} 23:30:00` });
  await answer(pool, user.id, { question: Q[1], correct: true, confidence: 2, at: `${addDays(today, -1)} 00:30:00` });
  await answer(pool, user.id, { question: Q[2], correct: false, at: `${addDays(today, -2)} 23:30:00` });

  const p = await profile(get, user.oid);
  assert.equal(p.studyDays, 3);
  assert.equal(p.currentStreak, 3);
  assert.equal(p.longestStreak, 3);
  assert.equal(p.todayConfidence, 3);
  assert.deepEqual(p.window, { start: addDays(today, -29), end: today });
  assert.deepEqual(p.accuracy, [
    { day: addDays(today, -2), answered: 1, correct: 0 },
    { day: addDays(today, -1), answered: 1, correct: 1 },
    { day: today, answered: 1, correct: 1 },
  ]);
  assert.deepEqual(p.confidence, [
    { day: addDays(today, -1), running_total: 2 },
    { day: today, running_total: 5 },
  ]);
}));

const savedTimeZone = async (pool, userId) =>
  (await pool.query('SELECT time_zone FROM users WHERE id = $1', [userId])).rows[0].time_zone;

test("PUT /me/time-zone saves a known zone on the caller only, and GET /me returns each caller's own", { skip }, () => withApp(async ({ pool, get, put }) => {
  const user = await addUser(pool, null);
  const other = await addUser(pool, EAST.zone);
  assert.equal((await get('/api/me', user.oid)).body.timeZone, null);
  assert.equal((await get('/api/me', other.oid)).body.timeZone, EAST.zone);

  const res = await put('/api/me/time-zone', user.oid, { timeZone: WEST.zone });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { timeZone: WEST.zone });
  assert.equal(await savedTimeZone(pool, user.id), WEST.zone);
  assert.equal(await savedTimeZone(pool, other.id), EAST.zone, "another user's zone is unchanged");
  assert.equal((await get('/api/me', user.oid)).body.timeZone, WEST.zone);
  assert.equal((await get('/api/me', other.oid)).body.timeZone, EAST.zone);
}));

test('PUT /me/time-zone refuses a name that is not a zone with daylight-saving rules and stores nothing', { skip }, () => withApp(async ({ pool, put }) => {
  const none = await addUser(pool, null);
  const saved = await addUser(pool, EAST.zone);
  // 'UTC+5' and '+05:00' are accepted by AT TIME ZONE but are not zone names.
  // 'CET' is listed, but AT TIME ZONE reads it as a fixed offset (timeZoneNames.db.test.js).
  for (const timeZone of ['Mars/Olympus_Mons', 'UTC+5', '+05:00', 'america/new_york', '', 'CET']) {
    for (const user of [none, saved]) {
      const res = await put('/api/me/time-zone', user.oid, { timeZone });
      assert.equal(res.status, 400, `${JSON.stringify(timeZone)} should be refused`);
    }
  }
  assert.equal(await savedTimeZone(pool, none.id), null);
  assert.equal(await savedTimeZone(pool, saved.id), EAST.zone);
}));

test('a zone saved through PUT /me/time-zone is the one the profile counts days in', { skip }, () => withApp(async ({ pool, now, get, put }) => {
  const user = await addUser(pool, null);
  const today = dateAt(now, WEST.offsetHours);
  await answer(pool, user.id, { question: Q[0], correct: true, confidence: 3, at: storedUtc(today, '20:00', WEST.offsetHours) });

  assert.equal((await put('/api/me/time-zone', user.oid, { timeZone: WEST.zone })).status, 200);
  const p = await profile(get, user.oid);
  assert.equal(p.todayConfidence, 3);
  assert.deepEqual(p.window, { start: addDays(today, -29), end: today });
}));
