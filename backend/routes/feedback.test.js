const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const makeFeedbackRouter = require('./feedback');
const { listenForFetch } = require('../functions/listenForFetch.testutil');

// Integration-style tests of POST /feedback using the (pool) => router factory,
// in the same shape as domains.test.js: inject a fake pg pool, mount on an
// ephemeral server, drive it over HTTP. No new dependencies.
//
// The rate limiter is NOT exercised here — it is mounted in server.js, which calls
// app.listen() on require and so cannot be imported. It lives in
// middleware/feedbackLimiter.js precisely so it CAN be imported, and it has its own
// 429 tests in middleware/feedbackLimiter.test.js.

// Records every query so a test can assert the DB was never touched on a
// rejected payload. resolveUser() runs first and expects a row with an id.
const fakePool = () => {
  const queries = [];
  return {
    queries,
    query: async (text, params) => {
      queries.push({ text, params });
      return { rows: [{ id: 42 }] };
    },
  };
};

async function startServer(pool, auth = { oid: 'user-oid-1' }) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.auth = auth; next(); }); // stands in for middleware/auth
  app.use('/api', makeFeedbackRouter(pool));
  const server = await listenForFetch(app);
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

const post = (url, body) =>
  fetch(`${url}/api/feedback`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

test('POST /feedback stores a valid submission', async () => {
  const pool = fakePool();
  const { server, url } = await startServer(pool);
  try {
    const res = await post(url, { type: 'bug', message: '  the timer resets  ', page_url: '/study' });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { message: 'Feedback submitted. Thank you!' });

    const insert = pool.queries.at(-1);
    assert.match(insert.text, /INSERT INTO feedback/);
    assert.deepEqual(insert.params, [42, 'bug', 'the timer resets', '/study']); // message trimmed
  } finally {
    server.close();
  }
});

test('POST /feedback defaults a missing type to general and a missing page_url to null', async () => {
  const pool = fakePool();
  const { server, url } = await startServer(pool);
  try {
    const res = await post(url, { message: 'no type given' });
    assert.equal(res.status, 200);
    assert.deepEqual(pool.queries.at(-1).params, [42, 'general', 'no type given', null]);
  } finally {
    server.close();
  }
});

// Regression: a truthy non-string message must get a 400, not reach .trim().
test('POST /feedback rejects a non-string message with 400', async () => {
  for (const message of [123, true, { text: 'hi' }, ['hi']]) {
    const pool = fakePool();
    const { server, url } = await startServer(pool);
    try {
      const res = await post(url, { type: 'bug', message });
      assert.equal(res.status, 400, `expected 400 for message=${JSON.stringify(message)}`);
      assert.deepEqual(await res.json(), { error: 'Message is required.' });
      assert.equal(pool.queries.length, 0, 'must not reach the database');
    } finally {
      server.close();
    }
  }
});

test('POST /feedback rejects an empty or whitespace-only message', async () => {
  for (const message of ['', '   ', '\n\t']) {
    const pool = fakePool();
    const { server, url } = await startServer(pool);
    try {
      const res = await post(url, { message });
      assert.equal(res.status, 400);
      assert.equal(pool.queries.length, 0);
    } finally {
      server.close();
    }
  }
});

// The feedback table doubles as the admin alert queue. Without a whitelist a user
// could file a row that renders in the admin UI as a system-generated alert.
test('POST /feedback rejects a type outside the whitelist, including forged system types', async () => {
  for (const type of ['question_validity', 'video_rating', 'new_topic', 'question_flag', 'nonsense', 42]) {
    const pool = fakePool();
    const { server, url } = await startServer(pool);
    try {
      const res = await post(url, { type, message: 'looks legit' });
      assert.equal(res.status, 400, `expected 400 for type=${JSON.stringify(type)}`);
      assert.deepEqual(await res.json(), { error: 'Invalid feedback type.' });
      assert.equal(pool.queries.length, 0, 'must not reach the database');
    } finally {
      server.close();
    }
  }
});

// type is VARCHAR(50) and page_url VARCHAR(500): oversize values used to reach
// Postgres, raise 22001, and come back to the user as an opaque 500.
test('POST /feedback rejects an over-length page_url with 400, not 500', async () => {
  const pool = fakePool();
  const { server, url } = await startServer(pool);
  try {
    const res = await post(url, { message: 'hi', page_url: '/x'.repeat(300) }); // 600 chars
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /500 characters or fewer/);
    assert.equal(pool.queries.length, 0, 'must not reach the database');
  } finally {
    server.close();
  }
});

test('POST /feedback rejects an over-length message with 400', async () => {
  const pool = fakePool();
  const { server, url } = await startServer(pool);
  try {
    const res = await post(url, { message: 'a'.repeat(5001) });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /5000 characters or fewer/);
    assert.equal(pool.queries.length, 0, 'must not reach the database');
  } finally {
    server.close();
  }
});

test('POST /feedback accepts a message and page_url exactly at the limit', async () => {
  const pool = fakePool();
  const { server, url } = await startServer(pool);
  try {
    const res = await post(url, { message: 'a'.repeat(5000), page_url: 'b'.repeat(500) });
    assert.equal(res.status, 200);
  } finally {
    server.close();
  }
});

test('POST /feedback returns 500 when the insert throws', async () => {
  const throwingPool = { query: async () => { throw new Error('db down'); } };
  const { server, url } = await startServer(throwingPool);
  try {
    const res = await post(url, { message: 'valid message' });
    assert.equal(res.status, 500);
    assert.deepEqual(await res.json(), { error: 'Failed to submit feedback.' });
  } finally {
    server.close();
  }
});
