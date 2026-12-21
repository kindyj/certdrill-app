const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { EventEmitter } = require('node:events');

// The two admin routes that check a client out of the pool for a transaction:
// DELETE /api/questions/:questionId (routes/deleteQuestion.js) and
// POST /api/admin/topics/merge (routes/adminTopicsMerge.js). Each test makes a
// step outside the happy path fail and asserts the route still answers 500.
//
// Every request carries a timeout: a handler that never answers fails the test
// instead of leaving it waiting.

// adminOnly hits the DB; the gate itself is not under test. Installed before
// ./adminTopicsMerge is required, because the router binds it at load time.
const adminOnlyPath = require.resolve('../middleware/adminOnly');
require.cache[adminOnlyPath] = {
  id: adminOnlyPath, filename: adminOnlyPath, loaded: true,
  exports: () => (_req, _res, next) => next(), children: [], paths: [],
};

const makeDeleteQuestionRouter = require('./deleteQuestion');
const makeAdminTopicsMergeRouter = require('./adminTopicsMerge');

const ADMIN_OID = 'admin-oid-under-test';

// deleteQuestion.js checks the caller against ADMIN_OIDS at request time.
async function withAdminOids(fn) {
  const before = process.env.ADMIN_OIDS;
  process.env.ADMIN_OIDS = ADMIN_OID;
  try {
    return await fn();
  } finally {
    if (before === undefined) delete process.env.ADMIN_OIDS;
    else process.env.ADMIN_OIDS = before;
  }
}

async function request(mount, method, path, body) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.auth = { oid: ADMIN_OID }; next(); }); // stands in for middleware/auth
  mount(app);
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      ...(body !== undefined && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(5_000),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  } finally {
    server.close();
  }
}

// A client whose queries succeed except those matching `failPattern`.
function fakeClient(failPattern) {
  const client = Object.assign(new EventEmitter(), {
    queries: [],
    released: 0,
    query: async (text) => {
      client.queries.push(text);
      if (failPattern && failPattern.test(text)) throw new Error('db unavailable');
      return { rows: [], rowCount: 0 };
    },
    release: () => { client.released += 1; },
  });
  return client;
}

const deleteQuestion = (pool) =>
  request((app) => app.use('/api/questions/:questionId', makeDeleteQuestionRouter(pool)), 'DELETE', '/api/questions/7');

test('DELETE /questions/:id returns 500 when no database client can be acquired', async () => {
  let connects = 0;
  const pool = { connect: async () => { connects += 1; throw new Error('timeout exceeded when trying to connect'); } };

  const res = await withAdminOids(() => deleteQuestion(pool));

  assert.equal(connects, 1);
  assert.equal(res.status, 500);
  assert.equal(res.body.success, false);
  assert.equal(res.body.message, 'Error deleting question');
});

test('DELETE /questions/:id returns 500 and releases the client when the delete and the rollback both fail', async () => {
  const client = fakeClient(/DELETE FROM user_answers|ROLLBACK/);
  const pool = { connect: async () => client };

  const res = await withAdminOids(() => deleteQuestion(pool));

  assert.equal(res.status, 500);
  assert.equal(res.body.message, 'Error deleting question');
  assert.ok(client.queries.includes('ROLLBACK'), 'a rollback was attempted');
  assert.equal(client.released, 1, 'the client goes back to the pool');
});

// The negative half: the same harness on the happy path, so the 500s above are
// not something this harness produces on its own.
test('DELETE /questions/:id still deletes and commits when nothing fails', async () => {
  const client = fakeClient(null);
  client.query = async (text) => {
    client.queries.push(text);
    if (/DELETE FROM questions/.test(text)) return { rows: [{ id: 7 }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  };
  const pool = { connect: async () => client };

  const res = await withAdminOids(() => deleteQuestion(pool));

  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.ok(client.queries.includes('COMMIT'));
  assert.equal(client.released, 1);
});

const passThrough = (_req, _res, next) => next();
const merge = (pool, body) =>
  request(
    (app) => app.use('/api/admin/topics', makeAdminTopicsMergeRouter(pool, passThrough)),
    'POST', '/api/admin/topics/merge', body,
  );

test('POST /admin/topics/merge returns 500 when no database client can be acquired', async () => {
  let connects = 0;
  const pool = { connect: async () => { connects += 1; throw new Error('timeout exceeded when trying to connect'); } };

  const res = await merge(pool, { sourceId: 1, targetId: 2, resolvedFields: { vendor: 'Cisco' } });

  assert.equal(connects, 1);
  assert.equal(res.status, 500);
  assert.deepEqual(res.body, { error: 'Merge failed.' });
});

test('POST /admin/topics/merge still validates before acquiring a client', async () => {
  let connects = 0;
  const pool = { connect: async () => { connects += 1; return fakeClient(null); } };

  const res = await merge(pool, { sourceId: 1, targetId: 1, resolvedFields: {} });

  assert.equal(res.status, 400);
  assert.equal(connects, 0);
});

// A connection that dies while a route holds its client emits 'error' on it. With no
// listener that is an uncaught exception and the server exits.
test('DELETE /questions/:id handles an error event on its client and removes the listener', async () => {
  const client = fakeClient(null);
  let sawListener = 0;
  client.query = async (text) => {
    client.queries.push(text);
    if (/DELETE FROM user_answers/.test(text)) {
      sawListener = client.listenerCount('error');
      client.emit('error', new Error('connection terminated'));
    }
    if (/DELETE FROM questions/.test(text)) return { rows: [{ id: 7 }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  };
  const res = await withAdminOids(() => deleteQuestion({ connect: async () => client }));
  assert.equal(sawListener, 1);
  assert.equal(res.status, 200);
  assert.equal(client.listenerCount('error'), 0);
  assert.equal(client.released, 1);
});

test('POST /admin/topics/merge handles an error event on its client and removes the listener', async () => {
  const client = fakeClient(null);
  let sawListener = 0;
  client.query = async (text) => {
    client.queries.push(text);
    sawListener = Math.max(sawListener, client.listenerCount('error'));
    if (/^SELECT id FROM topics WHERE id/.test(text)) {
      client.emit('error', new Error('connection terminated'));
      return { rows: [], rowCount: 0 };
    }
    return { rows: [], rowCount: 0 };
  };
  const res = await merge({ connect: async () => client }, { sourceId: 1, targetId: 2, resolvedFields: { vendor: 'Cisco' } });
  assert.equal(sawListener, 1);
  assert.equal(res.status, 404);
  assert.equal(client.listenerCount('error'), 0);
  assert.equal(client.released, 1);
});
