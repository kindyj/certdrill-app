const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const makeQuestionsRouter = require('./questions');
const { listenForFetch } = require('../functions/listenForFetch.testutil');

// Covers the input validation added for issue #17 on the two routes that persist
// self-reported study data: POST /questions/:id (is_correct) and POST
// /confidence/:id (confidence).
//
// Both validators run *before* resolveUser and before any pool.query, so a
// rejected request never touches auth or the DB — which is what lets these drive
// over real HTTP against a pool that would throw if it were ever called. Same
// no-new-dependencies approach as domains.test.js.

const explodingPool = { query: async () => { throw new Error('pool.query must not be reached on a rejected payload'); } };

async function startServer() {
  const app = express();
  app.use(express.json());
  app.use('/api', makeQuestionsRouter(explodingPool));
  const server = await listenForFetch(app);
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

async function post(url, path, body) {
  const res = await fetch(`${url}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

test('POST /questions/:id rejects a non-boolean is_correct', async () => {
  const { server, url } = await startServer();
  try {
    for (const is_correct of ['true', 1, 0, null, undefined, {}]) {
      const res = await post(url, '/api/questions/1', { answer: 'a', is_correct });
      assert.equal(res.status, 400, `is_correct=${JSON.stringify(is_correct)} should be rejected`);
      assert.match(res.body.error, /is_correct must be a boolean/);
    }
  } finally {
    server.close();
  }
});

test('POST /confidence/:id rejects anything outside the documented 1-3 scale', async () => {
  const { server, url } = await startServer();
  try {
    // 2147483647 and -5 are the values called out in issue #17: the column is a
    // bare integer with no CHECK, so these persisted and skewed that user's own
    // progress bars and study ordering.
    for (const confidence of [0, 4, -5, 2147483647, 1.5, '2', null, undefined, true]) {
      const res = await post(url, '/api/confidence/1', { confidence });
      assert.equal(res.status, 400, `confidence=${JSON.stringify(confidence)} should be rejected`);
      assert.match(res.body.error, /confidence must be an integer between 1 and 3/);
    }
  } finally {
    server.close();
  }
});
