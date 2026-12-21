const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { EventEmitter } = require('node:events');

// Who may delete a question (routes/deleteQuestion.js) and who may delete
// someone else's comment (routes/questionComments.js): a caller whose oid holds
// the 'admin' role in user_roles. ADMIN_OIDS is not consulted when unset.
// The real middleware/adminOnly runs; only the database is faked, and it
// answers the role lookup from a set of oids.

const makeDeleteQuestionRouter = require('./deleteQuestion');
const makeQuestionCommentsRouter = require('./questionComments');

const ADMIN_OID = 'oid-with-admin-role';
const PLAIN_OID = 'oid-without-admin-role';
const AUTHOR_USER_ID = 1;
const OTHER_USER_ID = 2;

function fakePool({ adminOids = [ADMIN_OID], roleLookupFails = false } = {}) {
  const state = { deletedQuestions: 0, deletedComments: 0, connects: 0 };
  const run = async (text, params = []) => {
    if (/FROM user_roles/.test(text)) {
      if (roleLookupFails) throw new Error('role lookup unavailable');
      return { rows: adminOids.includes(params[0]) ? [{ '?column?': 1 }] : [] };
    }
    if (/INSERT INTO users/.test(text)) {
      return { rows: [{ id: params[0] === PLAIN_OID ? OTHER_USER_ID : 99 }] };
    }
    if (/SELECT user_id FROM question_comments/.test(text)) {
      return { rows: [{ user_id: AUTHOR_USER_ID }] };
    }
    if (/DELETE FROM question_comments/.test(text)) {
      state.deletedComments += 1;
      return { rows: [], rowCount: 1 };
    }
    if (/DELETE FROM questions/.test(text)) {
      state.deletedQuestions += 1;
      return { rows: [{ id: 7 }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  };
  return {
    state,
    query: run,
    connect: async () => {
      state.connects += 1;
      const client = new EventEmitter(); // a pg client is an EventEmitter
      client.query = run;
      client.release = () => {};
      return client;
    },
  };
}

async function request(auth, mount, method, path) {
  const claims = typeof auth === 'string' ? { oid: auth } : auth;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.auth = claims; next(); }); // stands in for middleware/auth
  mount(app);
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method,
      signal: AbortSignal.timeout(5_000),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  } finally {
    server.close();
  }
}

async function withoutAdminOidsEnv(fn) {
  const before = process.env.ADMIN_OIDS;
  delete process.env.ADMIN_OIDS;
  try {
    return await fn();
  } finally {
    if (before !== undefined) process.env.ADMIN_OIDS = before;
  }
}

const deleteQuestion = (auth, pool) => request(
  auth,
  (app) => app.use('/api/questions/:questionId', makeDeleteQuestionRouter(pool)),
  'DELETE',
  '/api/questions/7',
);

const deleteComment = (auth, pool) => request(
  auth,
  (app) => app.use('/api', makeQuestionCommentsRouter(pool)),
  'DELETE',
  '/api/comments/5',
);

test('question delete: a caller with the admin role deletes, with ADMIN_OIDS unset', async () => {
  const pool = fakePool();
  const res = await withoutAdminOidsEnv(() => deleteQuestion(ADMIN_OID, pool));
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(pool.state.deletedQuestions, 1);
});

test('question delete: a caller without the admin role gets 403 and nothing is deleted', async () => {
  const pool = fakePool();
  const res = await withoutAdminOidsEnv(() => deleteQuestion(PLAIN_OID, pool));
  assert.equal(res.status, 403);
  assert.equal(pool.state.deletedQuestions, 0);
  assert.equal(pool.state.connects, 0);
});

test('question delete: a caller whose role was revoked gets 403', async () => {
  const pool = fakePool({ adminOids: [] });
  const res = await withoutAdminOidsEnv(() => deleteQuestion(ADMIN_OID, pool));
  assert.equal(res.status, 403);
  assert.equal(pool.state.deletedQuestions, 0);
});

test('comment delete: a caller with the admin role deletes another user\'s comment, with ADMIN_OIDS unset', async () => {
  const pool = fakePool({ adminOids: [PLAIN_OID] });
  const res = await withoutAdminOidsEnv(() => deleteComment(PLAIN_OID, pool));
  assert.equal(res.status, 200);
  assert.equal(pool.state.deletedComments, 1);
});

test('comment delete: a caller who is neither author nor admin gets 403', async () => {
  const pool = fakePool({ adminOids: [] });
  const res = await withoutAdminOidsEnv(() => deleteComment(PLAIN_OID, pool));
  assert.equal(res.status, 403);
  assert.equal(pool.state.deletedComments, 0);
});

test('comment delete: the author deletes their own comment without the admin role', async () => {
  const pool = fakePool({ adminOids: [] });
  // An oid that resolveUser maps to the comment's author.
  const originalQuery = pool.query;
  pool.query = async (text, params) =>
    /INSERT INTO users/.test(text) ? { rows: [{ id: AUTHOR_USER_ID }] } : originalQuery(text, params);
  const res = await withoutAdminOidsEnv(() => deleteComment(PLAIN_OID, pool));
  assert.equal(res.status, 200);
  assert.equal(pool.state.deletedComments, 1);
});

test('question delete: a failed role lookup denies a caller who is not in ADMIN_OIDS', async () => {
  const pool = fakePool({ roleLookupFails: true });
  const res = await withoutAdminOidsEnv(() => deleteQuestion(ADMIN_OID, pool));
  assert.equal(res.status, 403);
  assert.equal(pool.state.deletedQuestions, 0);
});

test('comment delete: a failed role lookup denies a caller who is neither author nor in ADMIN_OIDS', async () => {
  const pool = fakePool({ roleLookupFails: true });
  const res = await withoutAdminOidsEnv(() => deleteComment(PLAIN_OID, pool));
  assert.equal(res.status, 403);
  assert.equal(pool.state.deletedComments, 0);
});

test('question delete: with the role lookup failing, a caller listed in ADMIN_OIDS is still allowed', async () => {
  const pool = fakePool({ roleLookupFails: true });
  const before = process.env.ADMIN_OIDS;
  process.env.ADMIN_OIDS = ADMIN_OID;
  try {
    const res = await deleteQuestion(ADMIN_OID, pool);
    assert.equal(res.status, 200);
    assert.equal(pool.state.deletedQuestions, 1);
  } finally {
    if (before === undefined) delete process.env.ADMIN_OIDS;
    else process.env.ADMIN_OIDS = before;
  }
});

test('question delete: a token with only a sub claim is checked by that sub', async () => {
  const pool = fakePool({ adminOids: ['sub-with-admin-role'] });
  const allowed = await withoutAdminOidsEnv(() => deleteQuestion({ sub: 'sub-with-admin-role' }, pool));
  assert.equal(allowed.status, 200);
  const denied = await withoutAdminOidsEnv(() => deleteQuestion({ sub: 'some-other-sub' }, pool));
  assert.equal(denied.status, 403);
});

test('comment delete: a token with only a sub claim is checked by that sub', async () => {
  const pool = fakePool({ adminOids: ['sub-with-admin-role'] });
  const res = await withoutAdminOidsEnv(() => deleteComment({ sub: 'sub-with-admin-role' }, pool));
  assert.equal(res.status, 200);
  assert.equal(pool.state.deletedComments, 1);
});
