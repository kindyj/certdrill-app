const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { listenForFetch } = require('../functions/listenForFetch.testutil');

// POST /api/topics/chatgpt: request validation, and what the handler answers when
// one of its two database reads fails (issue #189).
//
// The real route factory is driven over HTTP on an ephemeral port with a fake pool.
// The Claude SDK and the embedding helper are replaced in require.cache BEFORE ./newTopic
// is required, because the route binds both at load time. The counters make "no
// paid call was made" an assertion rather than an assumption.
//
// Every request carries a timeout: a handler that never answers fails the test
// instead of leaving it waiting.

function stubModule(modulePath, exports) {
  const resolved = require.resolve(modulePath);
  require.cache[resolved] = {
    id: resolved, filename: resolved, loaded: true, exports, children: [], paths: [],
  };
}

const { installFakeClaude, response } = require('../functions/claudeSdk.testutil');
const claude = installFakeClaude();
claude.reply = async () => response({ officialName: 'Existing Topic' });

let embedCalls = 0;
stubModule('../functions/getEmbeddingsFromOpenAI', async () => {
  embedCalls += 1;
  return [0.1, 0.2, 0.3];
});

// MUST come after the stubs.
const newTopic = require('./newTopic');

// Routes on SQL text. `failOn` names which of the two reads that run before the
// model call should reject. The exact-match lookup returns a row only for
// 'Existing Topic', the name the stubbed model returns: the typed name runs the same
// lookup before the reads and finds nothing, and a request that gets past the model
// call ends in a 409, so nothing is ever inserted.
function fakePool({ failOn = null } = {}) {
  const queries = [];
  return {
    queries,
    query: async (text, params) => {
      queries.push({ text, params });
      if (/FROM topics WHERE group_id = \$1/.test(text)) {
        if (failOn === 'groupTopics') throw new Error('db unavailable');
        return { rows: [{ name: 'Topic A' }] };
      }
      if (/FROM domains d\s+JOIN groups g/.test(text)) {
        if (failOn === 'domainsGroups') throw new Error('db unavailable');
        return { rows: [{ domain_id: 1, domain_name: 'Cloud', group_id: 5, group_name: 'AWS' }] };
      }
      if (/WHERE t\.name = \$1/.test(text)) {
        return { rows: params[0] === 'Existing Topic' ? [{ id: 9, name: 'Existing Topic' }] : [] };
      }
      throw new Error(`unexpected query in test: ${text}`);
    },
  };
}

async function startServer(pool) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.auth = { oid: 'user-oid-1' }; next(); }); // stands in for middleware/auth
  newTopic(app, pool);
  const server = await listenForFetch(app);
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

async function postTopic(pool, body) {
  const { server, url } = await startServer(pool);
  try {
    const res = await fetch(`${url}/api/topics/chatgpt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5_000),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  } finally {
    server.close();
  }
}

const VALID = { topicName: 'Kubernetes', groupId: 5, groupName: 'Containers', domainName: 'Cloud' };

const resetCounters = () => { claude.requests.length = 0; embedCalls = 0; };

// --- database errors on the two reads before the model call ---

test('a database error on the group-topics read returns 500 without calling the model', async () => {
  resetCounters();
  const pool = fakePool({ failOn: 'groupTopics' });
  const res = await postTopic(pool, VALID);

  assert.equal(res.status, 500);
  assert.deepEqual(res.body, { error: 'Database query error' });
  assert.equal(claude.requests.length, 0, 'no model call after a failed read');
  assert.equal(embedCalls, 0);
});

test('a database error on the domains/groups read returns 500 without calling the model', async () => {
  resetCounters();
  const pool = fakePool({ failOn: 'domainsGroups' });
  const res = await postTopic(pool, VALID);

  assert.equal(res.status, 500);
  assert.deepEqual(res.body, { error: 'Database query error' });
  const reads = pool.queries.filter((q) => !/WHERE t\.name = \$1/.test(q.text));
  assert.equal(reads.length, 2, 'the first read ran and the second one failed');
  assert.equal(claude.requests.length, 0, 'no model call after a failed read');
  assert.equal(embedCalls, 0);
});

// --- groupId validation ---

// topics.group_id is a PostgreSQL integer. Each of these is either not an integer
// at all, not positive, or larger than the column can hold.
const BAD_GROUP_IDS = [
  'abc', '5abc', '1.5', '', '   ', '-1', '99999999999',
  1.5, 0, -1, 2147483648,
  true, null, {}, [5], { toString: 1 },
];

test('reject a groupId that is not a positive integer with 400 before querying', async () => {
  for (const groupId of BAD_GROUP_IDS) {
    resetCounters();
    const pool = fakePool();
    const res = await postTopic(pool, { ...VALID, groupId });
    assert.equal(res.status, 400, `expected 400 for groupId=${JSON.stringify(groupId)}`);
    assert.deepEqual(res.body, { error: 'groupId must be a positive integer.' });
    assert.equal(pool.queries.length, 0, `no query for groupId=${JSON.stringify(groupId)}`);
    assert.equal(claude.requests.length, 0);
  }
});

test('reject a missing groupId with 400 before querying', async () => {
  resetCounters();
  const pool = fakePool();
  const { groupId: _omit, ...withoutGroupId } = VALID;
  const res = await postTopic(pool, withoutGroupId);
  assert.equal(res.status, 400);
  assert.equal(pool.queries.length, 0);
});

// The frontend sends groupId as a string from a <select> (StudyPage.js) and as a
// number from the wrong-group suggestion. Both must pass, and the query must
// receive the integer.
test('a positive integer groupId, as a number or a numeric string, reaches the query as an integer', async () => {
  for (const groupId of [5, '5', 2147483647]) {
    resetCounters();
    const pool = fakePool();
    const res = await postTopic(pool, { ...VALID, groupId });
    assert.equal(res.status, 409, `expected the exact-match 409 for groupId=${JSON.stringify(groupId)}`);
    assert.equal(res.body.warning, 'exact_match');
    const groupRead = pool.queries.find((q) => /FROM topics WHERE group_id = \$1/.test(q.text));
    assert.deepEqual(groupRead.params, [Number(groupId)], 'the group-topics read gets the parsed integer');
    assert.equal(claude.requests.length, 1);
  }
});

// --- groupName / domainName type checks ---

// Both are interpolated into the prompt with String.prototype.replace and
// length-checked, which assumes a string.
const NON_STRINGS = [123, true, ['x'], { toString: 1 }, { length: { toString: 1 } }];

test('reject a non-string groupName with 400 before querying', async () => {
  for (const groupName of NON_STRINGS) {
    resetCounters();
    const pool = fakePool();
    const res = await postTopic(pool, { ...VALID, groupName });
    assert.equal(res.status, 400, `expected 400 for groupName=${JSON.stringify(groupName)}`);
    assert.deepEqual(res.body, { error: 'groupName and domainName must be strings.' });
    assert.equal(pool.queries.length, 0);
  }
});

test('reject a non-string domainName with 400 before querying', async () => {
  for (const domainName of NON_STRINGS) {
    resetCounters();
    const pool = fakePool();
    const res = await postTopic(pool, { ...VALID, domainName });
    assert.equal(res.status, 400, `expected 400 for domainName=${JSON.stringify(domainName)}`);
    assert.deepEqual(res.body, { error: 'groupName and domainName must be strings.' });
    assert.equal(pool.queries.length, 0);
  }
});

// StudyPage.js derives both names with `.find(...)?.name`, which can be undefined,
// so an absent name must still be accepted.
test('an absent groupName and domainName are still accepted', async () => {
  resetCounters();
  const pool = fakePool();
  const res = await postTopic(pool, { topicName: 'Kubernetes', groupId: 5 });
  assert.equal(res.status, 409);
  assert.equal(res.body.warning, 'exact_match');
});

// An explicit null name is treated like an absent one.
test('a null groupName or domainName is accepted', async () => {
  for (const names of [{ groupName: null }, { domainName: null }]) {
    resetCounters();
    const res = await postTopic(fakePool(), { ...VALID, ...names });
    assert.equal(res.status, 409, JSON.stringify(names));
    assert.equal(res.body.warning, 'exact_match');
    assert.equal(claude.requests.length, 1);
  }
});

// --- what is stored ---

for (const [officialUrl, stored] of [['https://example.com/exam', 'https://example.com/exam'], ['javascript:alert(1)', null], [null, null]]) {
  test(`a new topic with the address ${officialUrl} is stored with ${stored}`, async () => {
    const reply = claude.reply;
    claude.reply = async () => response({ officialName: 'New Topic', officialUrl });
    const reads = fakePool();
    let inserted = null;
    const pool = {
      query: async (text, params) => {
        if (/^INSERT INTO topics/.test(text)) { inserted = { text, params }; return { rows: [{ id: 1 }] }; }
        if (/users|INSERT INTO feedback/.test(text)) return { rows: [{ id: 1 }] };
        return reads.query(text, params);
      },
    };
    try {
      const res = await postTopic(pool, { ...VALID, groupId: '5', force: true });
      assert.equal(res.status, 200);
    } finally {
      claude.reply = reply;
    }
    const columns = inserted.text.match(/\(([^)]+)\)/)[1].split(', ');
    assert.equal(inserted.params[columns.indexOf('official_url')], stored);
    assert.strictEqual(inserted.params[columns.indexOf('group_id')], 5, 'the parsed integer is stored');
  });
}
