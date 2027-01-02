const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { listenForFetch } = require('../functions/listenForFetch.testutil');

// Why this file exists: PATCH /api/admin/topics/:id used to regenerate the topic
// embedding — a PAID OpenAI call — whenever `name` was merely PRESENT in the request
// body, not when it had actually changed. Both frontend callers (TopicsTab.js:55,
// NewTopicModal.js:63) always send `name`, so every admin save bought an embedding for
// a byte-identical string, including saves that only touched official_url. (Issue #77.)
//
// A comment claiming "we only embed on a real rename" is not evidence. The only
// evidence is counting the calls, which is what these tests do: the stub increments a
// counter, and an assertion of 0 is what distinguishes the fix from the old behaviour.

// Replace a module in the require cache BEFORE ./adminTopics pulls it in. The embedding
// stub must be installed first — the real one bills OpenAI.
function stubModule(modulePath, exports) {
  const resolved = require.resolve(modulePath);
  require.cache[resolved] = {
    id: resolved, filename: resolved, loaded: true, exports, children: [], paths: [],
  };
}

let embedCalls = 0;
let embedShouldThrow = false;
stubModule('../functions/getEmbeddingsFromOpenAI', async () => {
  embedCalls += 1;
  if (embedShouldThrow) throw new Error('openai unavailable');
  return [0.1, 0.2, 0.3];
});
// adminOnly hits the DB; the gate itself is not what is under test here.
stubModule('../middleware/adminOnly', () => (_req, _res, next) => next());

const makeAdminTopicsRouter = require('./adminTopics');

// Dispatches on SQL text so the test can see BOTH what was read and what was written.
function fakePool({
  currentName = 'Networking',
  exists = true,
  embeddingMissing = false,
  lookupThrows = false,
} = {}) {
  const seen = { selects: 0, updateSql: null, updateValues: null };
  const pool = {
    seen,
    query: async (sql, values) => {
      // Matches the handler's pre-check: SELECT name, embedding IS NULL AS ...
      if (/^\s*SELECT name, embedding IS NULL/.test(sql)) {
        seen.selects += 1;
        if (lookupThrows) throw new Error('db down');
        return { rows: exists ? [{ name: currentName, embedding_missing: embeddingMissing }] : [] };
      }
      if (/SELECT t\.\*/.test(sql)) return { rows: [] };  // the GET list
      seen.updateSql = sql;
      seen.updateValues = values;
      return { rows: [{ id: 1, name: values[0] }] };
    },
  };
  return pool;
}

// Read back what the UPDATE actually wrote to a given column.
function writtenValue(seen, column) {
  const clauses = seen.updateSql.match(/SET (.*) WHERE/)[1].split(', ');
  const idx = clauses.findIndex((c) => c.startsWith(`${column} =`));
  return idx === -1 ? undefined : seen.updateValues[idx];
}

async function patchTopic(pool, body) {
  const app = express();
  app.use(express.json());
  app.use('/api', makeAdminTopicsRouter(pool));
  const server = await listenForFetch(app);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/topics/1`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  } finally {
    server.close();
  }
}

test('an unchanged name does NOT buy a new embedding', async () => {
  embedCalls = 0;
  const pool = fakePool({ currentName: 'Networking' });
  // Exactly the shape TopicsTab.js sends when the admin edited only official_url.
  const res = await patchTopic(pool, { name: 'Networking', official_url: 'https://example.com' });

  assert.equal(res.status, 200);
  assert.equal(embedCalls, 0, 'a no-op rename must not call the paid embedding API');
  assert.equal(pool.seen.selects, 1, 'the current name is read once to compare against');
  assert.ok(!/embedding = /.test(pool.seen.updateSql), 'no embedding column in the UPDATE');
});

test('a real rename DOES regenerate the embedding', async () => {
  embedCalls = 0;
  const pool = fakePool({ currentName: 'Networking' });
  const res = await patchTopic(pool, { name: 'Network Fundamentals' });

  assert.equal(res.status, 200);
  assert.equal(embedCalls, 1, 'a genuine rename must refresh the embedding');
  assert.ok(/embedding = /.test(pool.seen.updateSql), 'the UPDATE writes the new embedding');
});

// The write path stores name.trim() (adminTopics.js), so the comparison has to trim too
// — otherwise re-saving a name with stray whitespace looks like a rename forever and
// re-buys an embedding on every single save.
test('a whitespace-only difference is not a rename', async () => {
  embedCalls = 0;
  const pool = fakePool({ currentName: 'Networking' });
  const res = await patchTopic(pool, { name: '  Networking  ' });

  assert.equal(res.status, 200);
  assert.equal(embedCalls, 0, 'trimmed-equal names must not spend an embedding');
});

// The `|| embedding_missing` half of the guard: saving a topic repairs a NULL embedding.
test('a missing embedding is regenerated even when the name is unchanged', async () => {
  embedCalls = 0;
  const pool = fakePool({ currentName: 'Networking', embeddingMissing: true });
  const res = await patchTopic(pool, { name: 'Networking' });

  assert.equal(res.status, 200);
  assert.equal(embedCalls, 1, 'a NULL embedding must still self-heal on save');
  assert.ok(/embedding = /.test(pool.seen.updateSql));
});

// If the paid call fails during a REAL rename, the row must not keep the OLD name's
// vector under the NEW name: topics.embedding is read by /admin/topics/similar, the
// duplicate check and newTopic dedup, so a silently stale vector is wrong forever.
// NULL is the honest state and is the one /backfill-embeddings can repair.
test('a failed embedding on a real rename writes NULL, never a stale vector', async () => {
  embedCalls = 0;
  embedShouldThrow = true;
  try {
    const pool = fakePool({ currentName: 'Networking' });
    const res = await patchTopic(pool, { name: 'Network Fundamentals' });

    assert.equal(res.status, 200, 'the rename itself still succeeds');
    assert.equal(embedCalls, 1);
    assert.ok(/embedding = /.test(pool.seen.updateSql), 'the embedding column is written');
    assert.equal(writtenValue(pool.seen, 'embedding'), null, 'and it is written as NULL');
  } finally { embedShouldThrow = false; }
});

// A no-op save whose embedding call fails must NOT null out a perfectly good vector.
test('a failed embedding on a no-op save leaves the existing vector alone', async () => {
  embedCalls = 0;
  embedShouldThrow = true;
  try {
    const pool = fakePool({ currentName: 'Networking', embeddingMissing: false });
    const res = await patchTopic(pool, { name: 'Networking', vendor: 'Cisco' });

    assert.equal(res.status, 200);
    assert.equal(embedCalls, 0, 'no rename and no missing embedding means no paid call');
    assert.ok(!/embedding = /.test(pool.seen.updateSql), 'the embedding column is untouched');
  } finally { embedShouldThrow = false; }
});

// The name-lookup await sits before the handler's main try; it has its own
// try/catch, and a 500 here proves the error is handled.
test('a DB error during the name lookup returns 500', async () => {
  embedCalls = 0;
  const pool = fakePool({ lookupThrows: true });
  const res = await patchTopic(pool, { name: 'Anything' });

  assert.equal(res.status, 500);
  assert.deepEqual(res.body, { error: 'Failed to update topic.' });
  assert.equal(embedCalls, 0);
});

test('a missing topic 404s without spending an embedding', async () => {
  embedCalls = 0;
  const pool = fakePool({ exists: false });
  const res = await patchTopic(pool, { name: 'Anything' });

  assert.equal(res.status, 404);
  assert.equal(embedCalls, 0, 'do not pay OpenAI for a topic that does not exist');
});

// Guards the limiter actually being wired onto this route. The 429 assertion lives in
// middleware/aiLimiters.test.js; this only proves the route carries the limiter at all,
// which is the part a refactor would silently drop.
//
// Compare by IDENTITY against the exported instance, not by function name: every
// express-rate-limit middleware is anonymous, so a name check passes vacuously and
// would still "pass" with no limiter mounted at all.
test('the PATCH route carries the real adminWriteLimiter instance', () => {
  const { adminWriteLimiter } = require('../middleware/aiLimiters');
  const router = makeAdminTopicsRouter(fakePool());
  const patchLayer = router.stack.find(
    (l) => l.route && l.route.path === '/admin/topics/:id' && l.route.methods.patch,
  );
  assert.ok(patchLayer, 'PATCH /admin/topics/:id is registered');
  const handlers = patchLayer.route.stack.map((s) => s.handle);
  assert.ok(handlers.includes(adminWriteLimiter), 'adminWriteLimiter is in the PATCH middleware chain');

  // Negative half: the GET list makes no paid call and must stay unthrottled.
  const getLayer = router.stack.find(
    (l) => l.route && l.route.path === '/admin/topics' && l.route.methods.get,
  );
  assert.ok(getLayer, 'GET /admin/topics is registered');
  assert.ok(
    !getLayer.route.stack.map((s) => s.handle).includes(adminWriteLimiter),
    'the plain GET list must NOT be rate limited',
  );
});
