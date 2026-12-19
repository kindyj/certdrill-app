const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { once, EventEmitter } = require('node:events');
const checkQuota = require('./checkQuota');
const { aiGenerationLimiter, aiLimiter, studyLimiter } = require('./aiLimiters');
const { startApp } = require('./closeEarly.testutil');

// checkQuota writes one ai_usage row per request it lets through, and refuses once a user
// has `limit` rows for the endpoint today. These tests drive the real middleware over real
// HTTP and count the rows a stateful fake pool actually holds.

// Holds the ai_usage rows and answers COUNT from them. Understands only the statements
// checkQuota and resolveUser send, and throws on anything else rather than guessing.
//   admins       OIDs the user_roles query reports as admins
//   failSettle   the DELETE and UPDATE that checkQuota sends on finish reject
function fakePool({ admins = [], failSettle = false } = {}) {
  const usage = [];
  const userIds = new Map();
  const events = new EventEmitter();
  let nextId = 1;
  let countGate = null;
  let counts = 0;
  let settleAttempts = 0;
  return {
    usage,
    rows: (endpoint) => usage.filter((u) => u.endpoint === endpoint).length,
    counts: () => counts,
    settleAttempts: () => settleAttempts,
    // The next COUNT query waits until release() is called. `started` resolves when it begins.
    holdNextCount() {
      let release;
      countGate = new Promise((resolve) => { release = resolve; });
      return { started: once(events, 'count'), release: () => release() };
    },
    query: async (text, params) => {
      const sql = text.replace(/\s+/g, ' ').trim();
      if (/FROM user_roles/i.test(sql)) return { rows: admins.includes(params[0]) ? [{ '?column?': 1 }] : [] };
      if (/^INSERT INTO users/i.test(sql)) {
        if (!userIds.has(params[0])) userIds.set(params[0], userIds.size + 1);
        return { rows: [{ id: userIds.get(params[0]) }] };
      }
      if (/^SELECT COUNT\(\*\) FROM ai_usage/i.test(sql)) {
        counts++;
        const gate = countGate;
        countGate = null;
        events.emit('count');
        if (gate) await gate;
        const [userId, endpoint] = params;
        const n = usage.filter((u) => u.userId === userId && u.endpoint === endpoint).length;
        return { rows: [{ count: String(n) }] };
      }
      if (/^INSERT INTO ai_usage \(user_id, endpoint(, duration_ms)?\) VALUES \(\$1, \$2(, \$3)?\)( RETURNING id)?$/i.test(sql)) {
        const row = { id: nextId++, userId: params[0], endpoint: params[1], durationMs: params[2] ?? null };
        usage.push(row);
        // Like PostgreSQL: an INSERT returns rows only with a RETURNING clause.
        return { rows: /RETURNING id$/i.test(sql) ? [{ id: row.id }] : [] };
      }
      if (failSettle && /^(DELETE FROM|UPDATE) ai_usage /i.test(sql)) {
        settleAttempts++;
        throw new Error('database unavailable');
      }
      if (/^DELETE FROM ai_usage WHERE id = \$1$/i.test(sql)) {
        const i = usage.findIndex((u) => u.id === params[0]);
        if (i !== -1) usage.splice(i, 1);
        return { rows: [], rowCount: i === -1 ? 0 : 1 };
      }
      if (/^UPDATE ai_usage SET duration_ms = \$1 WHERE id = \$2$/i.test(sql)) {
        const row = usage.find((u) => u.id === params[1]);
        if (row) row.durationMs = params[0];
        return { rows: [], rowCount: row ? 1 : 0 };
      }
      throw new Error(`fake pool does not understand: ${sql}`);
    },
  };
}

const LIMIT = 10;
const DAILY_LIMIT = /Daily limit of 10 reached/;

const quotaApp = (pool, { method = 'post', endpoint = 'lab_guide', before } = {}) => startApp({
  method,
  path: '/quota',
  mount: (a) => a.use('/quota', ...(before ? [before] : []), checkQuota(pool, endpoint, LIMIT)),
});

test('checkQuota records usage for a POST whose connection closes before the response ends', async () => {
  const pool = fakePool();
  const app = await quotaApp(pool);
  try {
    for (let i = 0; i < LIMIT; i++) {
      const r = await app.closeEarly({ user: 'post-close-early' });
      assert.equal(r.sawResponse, false, `request ${i + 1}: the client received no response`);
    }
    assert.equal(app.stats.handlerRuns, LIMIT, 'the handler ran for every request');
    assert.equal(app.stats.closedBeforeWrite, LIMIT, 'every response closed before the handler wrote');
    assert.equal(pool.rows('lab_guide'), LIMIT, 'one usage row per request');
    const next = await app.send({ user: 'post-close-early' });
    assert.equal(next.status, 429);
    assert.match(next.body.error, DAILY_LIMIT);
  } finally { await app.close(); }
});

test('checkQuota records usage for a GET whose connection closes before the response ends', async () => {
  const pool = fakePool();
  const app = await quotaApp(pool, { method: 'get', endpoint: 'question_generation' });
  try {
    for (let i = 0; i < LIMIT; i++) {
      assert.equal((await app.closeEarly({ user: 'get-close-early' })).sawResponse, false);
    }
    assert.equal(app.stats.closedBeforeWrite, LIMIT);
    assert.equal(pool.rows('question_generation'), LIMIT);
    assert.equal((await app.send({ user: 'get-close-early' })).status, 429);
  } finally { await app.close(); }
});

for (const method of ['post', 'get']) {
  test(`checkQuota records usage for every ${method.toUpperCase()} pipelined on one connection that closes before the responses end`, { timeout: 10_000 }, async () => {
    const pool = fakePool();
    const app = await quotaApp(pool, { method });
    try {
      const { bytesReceived } = await app.pipelineAndClose({ users: ['pipe', 'pipe', 'pipe'] });
      assert.equal(bytesReceived, 0, 'the client received nothing');
      assert.equal(app.stats.handlerRuns, 3, 'all three handlers ran');
      assert.equal(app.stats.closedBeforeWrite, 3, 'after the connection had closed');
      assert.equal(pool.rows('lab_guide'), 3, 'one usage row per request');
    } finally { await app.close(); }
  });
}

test('checkQuota records usage when the response closes while the quota check is still running', async () => {
  const pool = fakePool();
  const server = new EventEmitter();
  const app = await quotaApp(pool, {
    before: (_req, res, next) => { res.once('close', () => server.emit('close')); next(); },
  });
  try {
    // The client closes while COUNT is pending; COUNT returns once the server has seen the close.
    const hold = pool.holdNextCount();
    const serverSawClose = once(server, 'close');
    serverSawClose.then(hold.release);
    const r = await app.closeEarly({ user: 'close-during-check', closeWhen: () => hold.started });
    await serverSawClose;
    assert.equal(r.sawResponse, false, 'the client received no response');
    assert.equal(app.stats.handlerRuns, 1, 'the handler still ran');
    assert.equal(app.stats.closedBeforeWrite, 1, 'after the response had closed');
    assert.equal(pool.rows('lab_guide'), 1, 'and its usage was recorded');
  } finally { await app.close(); }
});

test('checkQuota records the usage row before the route runs', async () => {
  const pool = fakePool();
  let rowsWhenRouteRan;
  const app = await startApp({
    method: 'post',
    path: '/quota',
    mount: (a) => a.use('/quota', checkQuota(pool, 'lab_guide', LIMIT), (_req, _res, next) => {
      rowsWhenRouteRan = pool.rows('lab_guide');
      next();
    }),
  });
  try {
    assert.equal((await app.send({ user: 'admission' })).status, 200);
    assert.equal(rowsWhenRouteRan, 1);
  } finally { await app.close(); }
});

test('checkQuota records exactly one row for a response that ends with 2xx, with its duration', async () => {
  const pool = fakePool();
  const app = await quotaApp(pool);
  try {
    assert.equal((await app.send({ user: 'ok' })).status, 200);
    assert.equal(pool.rows('lab_guide'), 1);
    assert.equal(typeof pool.usage[0].durationMs, 'number', 'duration_ms is written when the response finishes');
  } finally { await app.close(); }
});

test('checkQuota keeps the row for a response that ends with 3xx', async () => {
  const pool = fakePool();
  const app = await quotaApp(pool);
  try {
    for (const status of [302, 304]) {
      assert.equal((await app.send({ user: '3xx', headers: { 'X-Status': String(status) } })).status, status);
    }
    assert.equal(pool.rows('lab_guide'), 2);
  } finally { await app.close(); }
});

test('checkQuota records no usage for a response that ends with 400 or more', async () => {
  const pool = fakePool();
  const app = await quotaApp(pool);
  try {
    for (const status of [400, 409, 500, 503]) {
      assert.equal((await app.send({ user: 'errors', headers: { 'X-Status': String(status) } })).status, status);
    }
    assert.equal(pool.rows('lab_guide'), 0);
  } finally { await app.close(); }
});

test('checkQuota keeps the row for a response that ends with 400 or more after the route marked a paid call', async () => {
  const pool = fakePool();
  const app = await quotaApp(pool);
  try {
    for (const status of [409, 500, 503]) {
      const headers = { 'X-Status': String(status), 'X-Paid-Call': '1' };
      assert.equal((await app.send({ user: 'paid-errors', headers })).status, status);
    }
    assert.equal(pool.rows('lab_guide'), 3);
  } finally { await app.close(); }
});

test('checkQuota completes the response when the query that settles the usage row fails', async () => {
  const pool = fakePool({ failSettle: true });
  const app = await quotaApp(pool);
  let rejection = null;
  const onRejection = (reason) => { rejection = reason; };
  process.on('unhandledRejection', onRejection);
  const logged = [];
  const realConsoleError = console.error;
  console.error = (...args) => { logged.push(args.join(' ')); };
  try {
    assert.equal((await app.send({ user: 'settle-fails' })).status, 200, 'a 2xx, settled with UPDATE');
    const failed = await app.send({ user: 'settle-fails', headers: { 'X-Status': '400' } });
    assert.equal(failed.status, 400, 'a 400, settled with DELETE');
    await new Promise((resolve) => setTimeout(resolve, 20)); // let any pending rejection surface
    assert.equal(pool.settleAttempts(), 2, 'both settle queries ran and failed');
    assert.equal(rejection, null, `an unhandled rejection escaped: ${rejection && rejection.message}`);
    assert.equal(logged.filter((line) => /\[checkQuota\]/.test(line)).length, 2, 'each failure is logged');
  } finally {
    console.error = realConsoleError;
    process.off('unhandledRejection', onRejection);
    await app.close();
  }
});

test('checkQuota records a usage row for every admin request and does not apply the daily limit', async () => {
  const pool = fakePool({ admins: ['admin-oid'] });
  const app = await quotaApp(pool);
  try {
    for (let i = 0; i < LIMIT + 1; i++) {
      assert.equal((await app.send({ user: 'admin-oid' })).status, 200, `request ${i + 1}`);
    }
    assert.equal(pool.rows('lab_guide'), LIMIT + 1, 'one usage row per request');
    assert.equal(pool.counts(), 0, 'the daily count is not queried for an admin');
  } finally { await app.close(); }
});

// ---------------------------------------------------------------------------------------
// The mounted chains. server.js calls app.listen() on require, so it cannot be imported;
// these lift the literal mount lines out of it and run them, so a change to a mount line
// (a limiter swapped or dropped, checkQuota removed) is what the test exercises.

const SERVER = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

function mountLine(prefix) {
  const start = SERVER.indexOf(`app.use('${prefix}',`);
  assert.notEqual(start, -1, `server.js no longer mounts middleware on ${prefix}`);
  return SERVER.slice(start, SERVER.indexOf('\n', start));
}

// aiLogger only writes log lines, so a pass-through stands in for it to keep test output clean.
const quietLogger = (_req, _res, next) => next();

function mountFromServer(prefix, pool) {
  const run = new Function(
    'app', 'pool', 'aiGenerationLimiter', 'aiLimiter', 'studyLimiter', 'aiLogger', 'checkQuota',
    mountLine(prefix),
  );
  return (app) => run(app, pool, aiGenerationLimiter, aiLimiter, studyLimiter, quietLogger, checkQuota);
}

test('POST /api/labguides/chatgpt counts requests whose connection closes early against the limiter and the quota', async () => {
  const pool = fakePool();
  const app = await startApp({
    method: 'post',
    path: '/api/labguides/chatgpt',
    mount: mountFromServer('/api/labguides/chatgpt', pool),
  });
  try {
    for (let i = 0; i < 10; i++) {
      assert.equal((await app.closeEarly({ user: 'labguide' })).sawResponse, false);
    }
    assert.equal(app.stats.closedBeforeWrite, 10);
    assert.equal(pool.rows('lab_guide'), 10, 'usage recorded for every request');
    const next = await app.closeEarly({ user: 'labguide' });
    assert.equal(next.status, 429, 'refused before the handler runs');
    assert.match(next.body.error, /Too many requests/, 'by the 10-per-window limiter');
    assert.equal(app.stats.handlerRuns, 10);
  } finally { await app.close(); }
});

test('POST /api/labguides/chatgpt counts pipelined requests on a connection that closes early', { timeout: 10_000 }, async () => {
  const pool = fakePool();
  const app = await startApp({
    method: 'post',
    path: '/api/labguides/chatgpt',
    mount: mountFromServer('/api/labguides/chatgpt', pool),
  });
  try {
    await app.pipelineAndClose({ users: ['lab-pipe', 'lab-pipe', 'lab-pipe'] });
    assert.equal(app.stats.closedBeforeWrite, 3);
    assert.equal(pool.rows('lab_guide'), 3, 'usage recorded for every request');
    const next = await app.send({ user: 'lab-pipe' });
    assert.equal(next.headers.get('ratelimit-remaining'), String(10 - 4), 'the limiter counted all three');
  } finally { await app.close(); }
});

test('POST /api/topics/chatgpt counts requests whose connection closes early against the limiter and the quota', async () => {
  const pool = fakePool();
  const app = await startApp({
    method: 'post',
    path: '/api/topics/chatgpt',
    mount: mountFromServer('/api/topics/chatgpt', pool),
  });
  try {
    for (let i = 0; i < 10; i++) {
      assert.equal((await app.closeEarly({ user: 'topic' })).sawResponse, false);
    }
    assert.equal(app.stats.closedBeforeWrite, 10);
    assert.equal(pool.rows('topic_generation'), 10, 'usage recorded for every request');
    const next = await app.send({ user: 'topic' });
    assert.equal(next.status, 429);
    assert.match(next.body.error, DAILY_LIMIT, 'the daily quota is reached first (10/day under a 30-per-window limiter)');
    // The limiter counted the 10 earlier requests plus this one.
    assert.equal(next.headers.get('ratelimit-remaining'), String(30 - 11));
    assert.equal(app.stats.handlerRuns, 10);
  } finally { await app.close(); }
});

test('POST /api/compute-similarity counts requests whose connection closes early against the limiter', async () => {
  const app = await startApp({
    method: 'post',
    path: '/api/compute-similarity',
    mount: mountFromServer('/api/compute-similarity', null),
  });
  try {
    for (let i = 0; i < 60; i++) {
      assert.equal((await app.closeEarly({ user: 'similarity' })).sawResponse, false);
    }
    assert.equal(app.stats.closedBeforeWrite, 60);
    const next = await app.send({ user: 'similarity' });
    assert.equal(next.status, 429);
    assert.match(next.body.error, /Too many requests/);
    assert.equal(app.stats.handlerRuns, 60);
  } finally { await app.close(); }
});

test('GET /api/questions/chatgpt counts requests whose connection closes early against the quota', async () => {
  const pool = fakePool();
  const app = await startApp({
    method: 'get',
    path: '/api/questions/chatgpt/generate/7',
    mount: mountFromServer('/api/questions/chatgpt', pool),
  });
  try {
    for (let i = 0; i < 10; i++) {
      assert.equal((await app.closeEarly({ user: 'question' })).sawResponse, false);
    }
    assert.equal(app.stats.closedBeforeWrite, 10);
    assert.equal(pool.rows('question_generation'), 10);
    assert.equal((await app.send({ user: 'question' })).status, 429);
    assert.equal(app.stats.handlerRuns, 10);
  } finally { await app.close(); }
});

test('GET /api/questions/chatgpt counts pipelined requests on a connection that closes early', { timeout: 10_000 }, async () => {
  const pool = fakePool();
  const app = await startApp({
    method: 'get',
    path: '/api/questions/chatgpt/generate/7',
    mount: mountFromServer('/api/questions/chatgpt', pool),
  });
  try {
    await app.pipelineAndClose({ users: ['q-pipe', 'q-pipe', 'q-pipe'] });
    assert.equal(app.stats.closedBeforeWrite, 3);
    assert.equal(pool.rows('question_generation'), 3, 'usage recorded for every request');
    const next = await app.send({ user: 'q-pipe' });
    assert.equal(next.headers.get('ratelimit-remaining'), String(10 - 4), 'the limiter counted all three');
  } finally { await app.close(); }
});
