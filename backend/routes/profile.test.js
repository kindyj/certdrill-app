const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const makeProfileRouter = require('./profile');

// Covers the streak fields added to GET /profile/stats for issue #29.
//
// Scope, honestly: the streak itself is computed in SQL (a gaps-and-islands
// grouping), and a fake pool cannot execute SQL — so what these tests pin is the
// *wiring*: that the 6th query's row reaches the client inside `stats`, that the
// other four result sets still land where they did, and that a missing streak row
// degrades to 0/0 instead of `undefined` reaching the stat card. The SQL's own
// behaviour (runs, gaps, the today-or-yesterday window) was verified by executing
// it against Postgres with fixture dates; see the PR for the cases and results.
//
// Same no-new-dependencies approach as domains.test.js: node:test + express +
// global fetch, so the npm audit gate keeps auditing production surface only.

// The route resolves the caller via resolveUser(req, pool), which upserts into
// `users` and reads back an id — so the fake pool has to answer that query too.
// Everything else is dispatched by matching a distinctive fragment of each SQL.
const fakePool = (overrides = {}) => ({
  query: async (sql) => {
    if (sql.includes('INSERT INTO users')) return { rows: [{ id: 42 }] };
    if (sql.includes('longest_streak')) return { rows: overrides.streak ?? [{ current_streak: 6, longest_streak: 12 }] };
    if (sql.includes('study_days')) {
      // A fake pool executes no SQL, so only emit a column the query text actually selects.
      const row = { total_answered: '30', total_correct: '21', study_days: '9' };
      if (sql.includes('avg_confidence')) row.avg_confidence = '2.10';
      return { rows: [row] };
    }
    if (sql.includes('question_count')) return { rows: overrides.topics ?? [] };
    if (sql.includes('FROM goals')) return { rows: [] };
    return { rows: [] };                                      // confidence + today_confidence
  },
});

async function getStats(pool) {
  const app = express();
  // Stand in for the JWT middleware: resolveUser only needs an oid/sub claim.
  app.use((req, _res, next) => { req.auth = { oid: 'test-oid' }; next(); });
  app.use('/api', makeProfileRouter(pool));
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/profile/stats`);
    return { status: res.status, body: await res.json() };
  } finally {
    server.close();
  }
}

test('GET /profile/stats returns the streak alongside the existing stats', async () => {
  const res = await getStats(fakePool());
  assert.equal(res.status, 200);
  assert.equal(res.body.stats.current_streak, 6);
  assert.equal(res.body.stats.longest_streak, 12);
  // The streak is additive — it must not displace what the four original queries returned.
  assert.equal(res.body.stats.study_days, '9');
  assert.equal(res.body.stats.total_answered, '30');
  assert.deepEqual(res.body.topics, []);
  assert.deepEqual(res.body.goals, []);
});

test('GET /profile/stats does not return an average-confidence figure', async () => {
  const res = await getStats(fakePool());
  assert.equal(res.status, 200);
  assert.equal('avg_confidence' in res.body.stats, false);
});

test('GET /profile/stats degrades to a 0/0 streak when the streak query returns no row', async () => {
  // Defensive: the aggregate always yields one row in practice. This pins the
  // fallback so a `0` reaches the stat card rather than `undefined`, which would
  // render as an empty value and read as a broken card.
  const res = await getStats(fakePool({ streak: [] }));
  assert.equal(res.status, 200);
  assert.equal(res.body.stats.current_streak, 0);
  assert.equal(res.body.stats.longest_streak, 0);
});

test('GET /profile/stats carries group_id and domain_id on each topic', async () => {
  // The Focus Areas deep-link (issue #33) writes domain/group/topic to localStorage and
  // needs all three ids; the topics query used to select none of the first two. If this
  // ever regresses, the entries silently become unclickable rather than erroring, so it
  // is worth pinning.
  const res = await getStats(fakePool({
    topics: [{ topic_id: 7, topic_name: 'Subnetting', vendor: 'CompTIA', group_id: 3, domain_id: 1, questions_answered: '12', correct: '4', last_studied: '2026-07-10T00:00:00Z', question_count: '40' }],
  }));
  assert.equal(res.status, 200);
  assert.equal(res.body.topics.length, 1);
  assert.equal(res.body.topics[0].group_id, 3);
  assert.equal(res.body.topics[0].domain_id, 1);
  assert.equal(res.body.topics[0].topic_id, 7);
});

test('GET /profile/stats returns 500 when a query throws', async () => {
  const res = await getStats({ query: async () => { throw new Error('db down'); } });
  assert.equal(res.status, 500);
  assert.deepEqual(res.body, { error: 'Database query error' });
});

// ── GET /profile/confidence-history (issue #25) ──────────────────────────────
// Again: the SQL is the interesting part and a fake pool cannot run it (the
// first-attempt dedup and the seed fold were verified by executing the shipped
// query text against Postgres over fixture rows — see the PR). What is pinned
// here is the merge: two independent result sets have to collapse into one topic
// list keyed by topic_id, with the topic universe driven by ANSWERS rather than
// by confidence scores.

async function getHistory(pool) {
  const app = express();
  app.use((req, _res, next) => { req.auth = { oid: 'test-oid' }; next(); });
  app.use('/api', makeProfileRouter(pool));
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/profile/confidence-history`);
    return { status: res.status, body: await res.json() };
  } finally {
    server.close();
  }
}

const historyPool = ({ confidence = [], accuracy = [] }) => ({
  query: async (sql) => {
    if (sql.includes('INSERT INTO users')) return { rows: [{ id: 42 }] };
    if (sql.includes('first_attempts')) return { rows: accuracy };
    if (sql.includes('running_total')) return { rows: confidence };
    return { rows: [{ start: '2026-06-13', end: '2026-07-12' }] };
  },
});

test('GET /profile/confidence-history merges both series onto one topic and returns the window', async () => {
  const res = await getHistory(historyPool({
    accuracy: [
      { topic_id: 1, topic_name: 'Networking', day: '2026-07-10', answered: 4, correct: 1 },
      { topic_id: 1, topic_name: 'Networking', day: '2026-07-11', answered: 2, correct: 2 },
    ],
    confidence: [
      { topic_id: 1, topic_name: 'Networking', day: '2026-07-11', running_total: '9' },
    ],
  }));

  assert.equal(res.status, 200);
  // The client derives its date range from this, so its absence would silently shift the
  // whole chart by a day for anyone far enough from UTC.
  assert.deepEqual(res.body.window, { start: '2026-06-13', end: '2026-07-12' });
  assert.equal(res.body.topics.length, 1);

  const topic = res.body.topics[0];
  assert.equal(topic.topic_name, 'Networking');
  assert.deepEqual(topic.accuracy, [
    { day: '2026-07-10', answered: 4, correct: 1 },
    { day: '2026-07-11', answered: 2, correct: 2 },
  ]);
  // running_total is a bigint over the wire; it must reach the chart as a number.
  assert.deepEqual(topic.data, [{ day: '2026-07-11', running_total: 9 }]);
});

test('GET /profile/confidence-history still charts a topic that has answers but no confidence scores', async () => {
  // The bug this fixes: confidence is an optional second click, and the old query keyed
  // the whole topic list off confidence rows — so a user who never touched the
  // Low/Medium/High buttons got an empty chart and no hint as to why.
  const res = await getHistory(historyPool({
    accuracy: [{ topic_id: 3, topic_name: 'Cloud', day: '2026-07-11', answered: 5, correct: 3 }],
    confidence: [],
  }));

  assert.equal(res.status, 200);
  assert.equal(res.body.topics.length, 1);
  assert.equal(res.body.topics[0].topic_name, 'Cloud');
  assert.deepEqual(res.body.topics[0].data, []);
  assert.equal(res.body.topics[0].accuracy.length, 1);
});
