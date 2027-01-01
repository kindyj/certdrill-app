const { test } = require('node:test');
const assert = require('node:assert/strict');
const { databaseTestsSkipped, withRolledBackTransaction } = require('../functions/testDatabase.testutil');
const { STORED_ENDPOINT, REVIEWED_ENDPOINT } = require('../functions/aiJobHealth');
const express = require('express');
const makeAdminCostsRouter = require('./adminCosts');
const { parseDays, DEFAULT_DAYS, MAX_DAYS } = require('./adminCosts');
const { listenForFetch } = require('../functions/listenForFetch.testutil');

// Regression tests for the unclamped `days` value (issue #15): an out-of-range value
// made `new Date(now - days * 86400000)` an Invalid Date, and .toISOString() threw
// RangeError inside the handler.
//
// Same conventions as domains.test.js: node:test + express + global fetch, no new deps.

const fakePool = (capture) => ({
  query: async (_sql, params) => {
    if (capture) capture.params = params;
    return { rows: [] };
  },
});

async function startServer(pool) {
  const app = express();
  app.use('/api/admin/costs', makeAdminCostsRouter(pool));
  const server = await listenForFetch(app);
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

test('parseDays defaults to 30 for missing, empty, and non-numeric input', () => {
  assert.equal(parseDays(undefined), DEFAULT_DAYS);
  assert.equal(parseDays(''), DEFAULT_DAYS);
  assert.equal(parseDays('abc'), DEFAULT_DAYS);
  assert.equal(parseDays(null), DEFAULT_DAYS);
  assert.equal(parseDays({}), DEFAULT_DAYS);
  assert.equal(parseDays([]), DEFAULT_DAYS);
});

test('parseDays rejects zero and negatives (a negative put the window start in the future)', () => {
  assert.equal(parseDays('0'), DEFAULT_DAYS);
  assert.equal(parseDays('-1'), DEFAULT_DAYS);
  assert.equal(parseDays('-99999'), DEFAULT_DAYS);
});

test('parseDays passes through valid values and caps at MAX_DAYS', () => {
  assert.equal(parseDays('1'), 1);
  assert.equal(parseDays('7'), 7);
  assert.equal(parseDays('365'), MAX_DAYS);
  assert.equal(parseDays('366'), MAX_DAYS);
  assert.equal(parseDays('99999999999999'), MAX_DAYS);
});

test('parseDays output can never produce an Invalid Date', () => {
  const hostile = ['99999999999999', '1e400', '999999999999999999999', '-99999999999999', 'Infinity', '9'.repeat(400)];
  const now = new Date();
  for (const raw of hostile) {
    const days = parseDays(raw);
    // The exact expression from the /azure and /anthropic handlers.
    assert.doesNotThrow(
      () => new Date(now - days * 24 * 60 * 60 * 1000).toISOString(),
      `days=${raw} produced an Invalid Date`
    );
    assert.ok(days >= 1 && days <= MAX_DAYS, `days=${raw} escaped the clamp as ${days}`);
  }
});

test('GET /internal clamps a hostile days value before it reaches the query', async () => {
  const capture = {};
  const { server, url } = await startServer(fakePool(capture));
  try {
    const res = await fetch(`${url}/api/admin/costs/internal?days=99999999999999`);
    assert.equal(res.status, 200);
    assert.equal(capture.params[0], MAX_DAYS);
  } finally {
    server.close();
  }
});

test('GET /internal leaves out the rows that record the result of a job: they are not calls', { skip: databaseTestsSkipped() }, async () => {
  await withRolledBackTransaction(async (pool) => {
    await pool.query('DELETE FROM ai_usage');
    await pool.query("INSERT INTO ai_usage (user_id, endpoint) VALUES (NULL, 'cron_daily'), (NULL, $1), (NULL, $2)", [STORED_ENDPOINT, REVIEWED_ENDPOINT]);
    const { server, url } = await startServer(pool);
    try {
      const { rows } = await (await fetch(`${url}/api/admin/costs/internal`)).json();
      // Another test file may commit usage rows of its own meanwhile.
      const inserted = rows.filter((r) => ['cron_daily', STORED_ENDPOINT, REVIEWED_ENDPOINT].includes(r.endpoint));
      assert.deepEqual(inserted.map((r) => [r.endpoint, r.requests]), [['cron_daily', 1]]);
    } finally {
      server.close();
    }
  });
});

test('GET /internal uses the default when days is absent', async () => {
  const capture = {};
  const { server, url } = await startServer(fakePool(capture));
  try {
    const res = await fetch(`${url}/api/admin/costs/internal`);
    assert.equal(res.status, 200);
    assert.equal(capture.params[0], DEFAULT_DAYS);
  } finally {
    server.close();
  }
});

test('the /azure handler answers a hostile days value with a handled error', async () => {
  // /azure returns 501 unless the AZURE_* env vars are set; set dummies to reach the date math.
  const saved = {};
  for (const k of ['AZURE_SUBSCRIPTION_ID', 'AZURE_SP_CLIENT_ID', 'AZURE_SP_CLIENT_SECRET', 'AZURE_SP_TENANT_ID']) {
    saved[k] = process.env[k];
    process.env[k] = 'test-dummy';
  }

  let rejection = null;
  const onRejection = (reason) => { rejection = reason; };
  process.on('unhandledRejection', onRejection);

  const { server, url } = await startServer(fakePool());
  try {
    // The token fetch to login.microsoftonline.com will fail (dummy creds / no network);
    // that failure is inside the try and yields a handled 500/502. The timeout makes
    // a handler that never responds fail fast instead of hanging the run.
    let res;
    try {
      res = await fetch(`${url}/api/admin/costs/azure?days=99999999999999`, {
        signal: AbortSignal.timeout(10_000),
      });
    } catch (err) {
      assert.fail(`GET /azure?days=<huge> never sent a response (issue #15). (${err.message})`);
    }
    assert.ok(res.status === 500 || res.status === 502, `expected a handled error, got ${res.status}`);

    await new Promise((r) => setImmediate(r)); // let any pending rejection surface
    assert.equal(rejection, null, `an unhandled rejection escaped: ${rejection && rejection.message}`);
  } finally {
    process.off('unhandledRejection', onRejection);
    server.close();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
