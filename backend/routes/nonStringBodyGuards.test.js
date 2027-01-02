const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const makeQuestionComments = require('./questionComments');
const makeQuestions = require('./questions');
const makeDomains = require('./domains');
const makeGroups = require('./groups');
const makeAdminQuestions = require('./adminQuestions');
const makeMe = require('./me');
const { listenForFetch } = require('../functions/listenForFetch.testutil');

// Regression suite for #68: each route must reject a non-string request field with
// 400 before calling a string method on it. Each test drives the real route factory
// over HTTP with a stubbed pool; if a guard is reverted, the handler throws and this
// test process fails.
//
// Same shape as feedback.test.js / domains.test.js: inject a fake pg pool, mount on
// an ephemeral server, no new dependencies, no network (guards reject before any
// OpenAI/YouTube call).

// Returns a row for every query: satisfies adminOnly's role check (rows.length) and
// the admin-questions COUNT (rows[0].total). Records queries so a test can prove no
// write happened on a rejected body.
const fakePool = () => {
  const queries = [];
  return {
    queries,
    query: async (text, params) => {
      queries.push({ text, params });
      return { rows: [{ id: 42, total: '0' }] };
    },
  };
};

async function startServer(routerFactory, pool, auth = { oid: 'admin-oid' }) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.auth = auth; next(); }); // stands in for middleware/auth
  app.use('/api', routerFactory(pool));
  const server = await listenForFetch(app);
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

const postJson = (url, path, body) =>
  fetch(`${url}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

// Truthy non-string values: they pass a `!value` check but are not strings.
const NON_STRINGS = [123, true, { text: 'hi' }, ['hi']];

const hasWrite = (queries) =>
  queries.some((q) => /INSERT INTO|UPDATE /i.test(q.text));

// --- User-reachable routes: any authenticated user can hit these ---

test('POST /comments/:questionId rejects a non-string body with 400', async () => {
  for (const body of NON_STRINGS) {
    const pool = fakePool();
    const { server, url } = await startServer(makeQuestionComments, pool);
    try {
      const res = await postJson(url, '/api/comments/5', { body });
      assert.equal(res.status, 400, `expected 400 for body=${JSON.stringify(body)}`);
      assert.deepEqual(await res.json(), { error: 'Comment body is required.' });
      assert.equal(hasWrite(pool.queries), false, 'must not reach an INSERT');
    } finally {
      server.close();
    }
  }
});

test('POST /questions/:questionId/flag rejects a non-string message with 400', async () => {
  for (const message of NON_STRINGS) {
    const pool = fakePool();
    const { server, url } = await startServer(makeQuestions, pool);
    try {
      const res = await postJson(url, '/api/questions/5/flag', { message });
      assert.equal(res.status, 400, `expected 400 for message=${JSON.stringify(message)}`);
      assert.deepEqual(await res.json(), { error: 'message is required.' });
      assert.equal(hasWrite(pool.queries), false, 'must not reach an INSERT');
    } finally {
      server.close();
    }
  }
});

test('PUT /me/time-zone rejects a missing or non-string timeZone with 400 before any query', async () => {
  for (const body of [{}, ...NON_STRINGS.map((timeZone) => ({ timeZone }))]) {
    const pool = fakePool();
    const { server, url } = await startServer(makeMe, pool);
    try {
      const res = await fetch(`${url}/api/me/time-zone`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 400, `expected 400 for body=${JSON.stringify(body)}`);
      assert.deepEqual(await res.json(), { error: 'timeZone must be a string.' });
      assert.deepEqual(pool.queries, [], 'must not query the database');
    } finally {
      server.close();
    }
  }
});

// --- Admin-only routes: adminOnly runs first (and queries the pool), so the guard
// is reached only after authorization. The fake pool authorizes any oid. ---

test('POST /domains rejects a non-string domainName with 400', async () => {
  for (const domainName of NON_STRINGS) {
    const pool = fakePool();
    const { server, url } = await startServer(makeDomains, pool);
    try {
      const res = await postJson(url, '/api/domains', { domainName });
      assert.equal(res.status, 400, `expected 400 for domainName=${JSON.stringify(domainName)}`);
      assert.deepEqual(await res.json(), { error: 'Domain name is required.' });
      assert.equal(hasWrite(pool.queries), false, 'must not reach an INSERT');
    } finally {
      server.close();
    }
  }
});

test('POST /groups rejects a non-string groupName with 400', async () => {
  for (const groupName of NON_STRINGS) {
    const pool = fakePool();
    const { server, url } = await startServer(makeGroups, pool);
    try {
      const res = await postJson(url, '/api/groups', { groupName, domainId: 1 });
      assert.equal(res.status, 400, `expected 400 for groupName=${JSON.stringify(groupName)}`);
      assert.deepEqual(await res.json(), { error: 'Group name is required.' });
      assert.equal(hasWrite(pool.queries), false, 'must not reach an INSERT');
    } finally {
      server.close();
    }
  }
});

// --- Query params: duplicate keys parse to an array; the handler must still answer 200. ---

test('GET /admin/questions accepts an array-valued search param', async () => {
  const pool = fakePool();
  const { server, url } = await startServer(makeAdminQuestions, pool);
  try {
    // ?search=a&search=b parses to ['a','b'] under Express's default query parser.
    const res = await fetch(`${url}/api/admin/questions?search=a&search=b`);
    assert.equal(res.status, 200, 'array search param must be handled');
    const json = await res.json();
    assert.equal(json.total, 0);
  } finally {
    server.close();
  }
});
