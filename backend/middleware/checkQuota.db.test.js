const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const checkQuota = require('./checkQuota');
const { startApp } = require('./closeEarly.testutil');
const { databaseTestsSkipped } = require('../functions/testDatabase.testutil');

// checkQuota's transaction and lock on a real PostgreSQL. Requests that run at once need
// several real connections, which a rolled-back transaction cannot give, so these tests
// commit rows and remove them afterwards.

const skip = databaseTestsSkipped();

const LIMIT = 10;
const LEARNER = { id: 920001, oid: 'dbtest-quota-learner' };
const OTHER = { id: 920002, oid: 'dbtest-quota-other' };
const USERS = [LEARNER, OTHER];
const { QUOTA_LOCK_KEY } = checkQuota;

// Runs `fn` with the two users stored and a pool of server.js's size.
async function withDatabase(fn) {
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 10, connectionTimeoutMillis: 5000 });
  const ids = USERS.map((u) => u.id);
  const cleanUp = async () => {
    await pool.query('DELETE FROM ai_usage WHERE user_id = ANY($1)', [ids]);
    await pool.query('DELETE FROM users WHERE id = ANY($1)', [ids]);
  };
  try {
    await cleanUp();
    for (const { id, oid } of USERS) await pool.query('INSERT INTO users (id, azure_oid) VALUES ($1, $2)', [id, oid]);
    await fn(pool);
  } finally {
    await cleanUp();
    await pool.end();
  }
}

const quotaApp = (pool, endpoint) => startApp({
  method: 'post',
  path: '/quota',
  mount: (a) => a.use('/quota', checkQuota(pool, endpoint, LIMIT)),
});

const addUses = (pool, user, endpoint, count, createdAt = 'NOW()') => pool.query(
  `INSERT INTO ai_usage (user_id, endpoint, created_at) SELECT $1, $2, ${createdAt} FROM generate_series(1, $3::int)`,
  [user.id, endpoint, count],
);

const usesToday = async (pool, user, endpoint) => (await pool.query(
  'SELECT COUNT(*)::int AS n FROM ai_usage WHERE user_id = $1 AND endpoint = $2 AND created_at >= CURRENT_DATE',
  [user.id, endpoint],
)).rows[0].n;

// Waits for the queries checkQuota sends after a response, then checks that `held` of the
// pool's connections are checked out.
async function assertConnectionsReturned(pool, held = 0) {
  const checkedOut = () => pool.totalCount - pool.idleCount;
  for (const deadline = Date.now() + 2_000; checkedOut() > held && Date.now() < deadline;) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(checkedOut(), held, 'every request returned its connection');
}

test('with one use left, requests that arrive together are admitted once', { skip, timeout: 60_000 }, () => withDatabase(async (pool) => {
  // Open every connection first, so the requests below run side by side.
  await Promise.all(Array.from({ length: 10 }, () => pool.query('SELECT pg_sleep(0.1)')));
  // Several rounds, each with its own endpoint name and so its own count.
  for (let round = 1; round <= 5; round++) {
    const endpoint = `dbtest_round_${round}`;
    await addUses(pool, LEARNER, endpoint, LIMIT, "NOW() - INTERVAL '1 day'"); // not today's
    await addUses(pool, LEARNER, endpoint, LIMIT - 1);
    const app = await quotaApp(pool, endpoint);
    try {
      const answers = await Promise.all(Array.from({ length: 20 }, () => app.send({ user: LEARNER.oid })));
      const count = (status) => answers.filter((a) => a.status === status).length;
      assert.deepEqual({ admitted: count(200), refused: count(429) }, { admitted: 1, refused: 19 }, `round ${round}`);
      assert.equal(app.stats.handlerRuns, 1, 'the route ran once');
      assert.equal(await usesToday(pool, LEARNER, endpoint), LIMIT);
      for (const { status, body } of answers) {
        if (status === 429) assert.deepEqual(body, { error: `Daily limit of 10 reached for ${endpoint}. Try again tomorrow.` });
      }
    } finally { await app.close(); }
  }
  await assertConnectionsReturned(pool);
}));

test('a request that waits too long for the user\'s lock is answered 503 and records nothing', { skip, timeout: 60_000 }, () => withDatabase(async (pool) => {
  const endpoint = 'dbtest_lock_held';
  const app = await quotaApp(pool, endpoint);
  const holder = await pool.connect();
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT pg_advisory_xact_lock($1, $2)', [QUOTA_LOCK_KEY, LEARNER.id]);

    const start = Date.now();
    const waiting = app.send({ user: LEARNER.oid }).then((answer) => ({ ...answer, ms: Date.now() - start }));
    const other = await app.send({ user: OTHER.oid });
    assert.equal(other.status, 200, 'another user is not held up');
    assert.ok(Date.now() - start < 1_000, 'and does not wait');

    const answer = await waiting;
    assert.equal(answer.status, 503);
    assert.equal(answer.body.code, 'quota_busy');
    assert.match(answer.body.error, /try again in a moment/);
    assert.ok(answer.ms >= 1_900 && answer.ms < 4_000, `answered after ${answer.ms} ms`);
    assert.equal(app.stats.handlerRuns, 1, 'only the other user\'s request reached the route');
    assert.equal(await usesToday(pool, LEARNER, endpoint), 0);
    await assertConnectionsReturned(pool, 1);

    await holder.query('ROLLBACK');
    assert.equal((await app.send({ user: LEARNER.oid })).status, 200, 'admitted once the lock is free');
    assert.equal(await usesToday(pool, LEARNER, endpoint), 1);
  } finally {
    await holder.query('ROLLBACK').catch(() => {});
    holder.release();
    await app.close();
  }
  await assertConnectionsReturned(pool);
}));
