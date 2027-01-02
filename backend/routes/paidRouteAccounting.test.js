const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const { installFakeClaude, response } = require('../functions/claudeSdk.testutil');
const { listenForFetch } = require('../functions/listenForFetch.testutil');

// The real paid routes, mounted behind the literal limiter + checkQuota lines from
// server.js, with every paid external call stubbed. Pins which answers spend a rate-limit
// hit and a daily-quota row: an answer given after the route started a paid call is
// charged whatever its status; an error answered before any paid call is free.
//
// The stubs go into require.cache BEFORE any router is required: the routes bind these
// modules at require time. The paid-call counters below are what make that observable
// (a route using the real module would make no stubbed call, and the counts would be 0).

delete process.env.QUESTION_GENERATION_PAUSED;

const paid = { responses: 0, embeddings: 0, questions: 0 };
// reply: what the stubbed model returns as its JSON text (null = no text).
// reject: when set, the model call rejects with this error instead of answering.
const model = { reply: null, reject: null };
let embed = async () => [1, 0, 0];

const claude = installFakeClaude();
claude.reply = async () => {
  paid.responses++;
  if (model.reject) throw model.reject;
  return model.reply === null ? response(null, { content: [] }) : response(model.reply);
};

const stub = (request, exports) => {
  const p = require.resolve(request);
  require.cache[p] = { id: p, filename: p, loaded: true, exports };
};
stub('../functions/getEmbeddingsFromOpenAI', (text) => embed(text));
stub('../functions/generateQuestion', async () => {
  paid.questions++;
  return [{ question_text: `question ${paid.questions}` }];
});

// MUST come after the stubs.
const checkQuota = require('../middleware/checkQuota');
const { quotaConnect } = require('../middleware/quotaClient.testutil');
const { aiGenerationLimiter, aiLimiter, studyLimiter } = require('../middleware/aiLimiters');
const newTopic = require('./newTopic');
const newLabGuide = require('./newLabGuide');
const newQuestion = require('./newQuestion');
const similarity = require('./similarity');
const adminTopicsMerge = require('./adminTopicsMerge');
const { PAUSE_ENV, TOPIC_PAUSED_MESSAGE } = require('../functions/generationPause');
const { PAYWALL_ENV } = require('../functions/paywallSwitch');

// ---- stateful fake pool -------------------------------------------------------------------
const EXISTING = { id: 9, name: 'Existing Topic', group_name: 'AWS', group_id: 2, domain_name: 'Cloud', domain_id: 1 };
const usage = [];
const userIds = new Map();
let nextUsageId = 1;
const rows = (user, endpoint) => usage.filter((u) => u.userId === userIds.get(user) && u.endpoint === endpoint).length;

const storedGuides = [];
const pool = {
  query: async (text, params) => {
    const sql = text.replace(/\s+/g, ' ').trim();
    // the free daily limit: a free user who has been served nothing today
    if (/^SELECT EXISTS \( SELECT 1 FROM user_roles/i.test(sql)) return { rows: [{ unlimited: false }] };
    if (/FROM stripe_subscriptions/i.test(sql)) return { rows: [{ subscribed: false }] };
    if (/FROM daily_question_serves/i.test(sql)) return { rows: [{ served_ids: [], resets_at: new Date('2026-03-11T00:00:00Z') }] };
    if (/FROM user_roles/i.test(sql)) return { rows: params[0] === 'admin-user' ? [{ '?column?': 1 }] : [] };
    if (/^INSERT INTO users/i.test(sql)) {
      if (!userIds.has(params[0])) userIds.set(params[0], userIds.size + 1);
      return { rows: [{ id: userIds.get(params[0]) }] };
    }
    if (/^SELECT COUNT\(\*\) FROM ai_usage/i.test(sql)) {
      return { rows: [{ count: String(usage.filter((u) => u.userId === params[0] && u.endpoint === params[1]).length) }] };
    }
    if (/^INSERT INTO ai_usage \(user_id, endpoint(, duration_ms)?\) VALUES \(\$1, \$2(, \$3)?\)( RETURNING id)?$/i.test(sql)) {
      const row = { id: nextUsageId++, userId: params[0], endpoint: params[1] };
      usage.push(row);
      // Like PostgreSQL: an INSERT returns rows only with a RETURNING clause.
      return { rows: /RETURNING id$/i.test(sql) ? [{ id: row.id }] : [] };
    }
    if (/^DELETE FROM ai_usage WHERE id = \$1$/i.test(sql)) {
      const i = usage.findIndex((u) => u.id === params[0]);
      if (i !== -1) usage.splice(i, 1);
      return { rows: [] };
    }
    if (/^UPDATE ai_usage SET duration_ms = \$1 WHERE id = \$2$/i.test(sql)) return { rows: [] };
    // newTopic
    if (/^SELECT \* FROM topics WHERE group_id = \$1/i.test(sql)) return { rows: [{ name: EXISTING.name }] };
    if (/FROM domains d JOIN groups g ON g\.domain_id = d\.id/i.test(sql)) {
      return { rows: [{ domain_id: 1, domain_name: 'Cloud', group_id: 2, group_name: 'AWS' }, { domain_id: 1, domain_name: 'Cloud', group_id: 3, group_name: 'Azure' }] };
    }
    if (/WHERE t\.name = \$1 AND t\.deleted_at IS NULL$/i.test(sql)) return { rows: params[0] === EXISTING.name ? [EXISTING] : [] };
    if (/WHERE t\.deleted_at IS NULL AND t\.embedding IS NOT NULL$/i.test(sql)) return { rows: [{ ...EXISTING, embedding: [1, 0, 0] }] };
    if (/^INSERT INTO topics/i.test(sql)) return { rows: [{ id: 99, name: params[0] }] };
    if (/^INSERT INTO feedback/i.test(sql)) return { rows: [] };
    // newLabGuide
    if (/FROM questions q INNER JOIN topics t/i.test(sql)) {
      return { rows: params[0] === 404 ? [] : [{ question_text: 'q', explanation: 'e', lab_guide: null, topic_name: 't', group_name: 'g', domain_name: 'd' }] };
    }
    if (/^UPDATE questions SET lab_guide/i.test(sql)) { storedGuides.push(params[0]); return { rows: [{ id: 1, lab_guide: params[0] }] }; }
    throw new Error(`fake pool does not understand: ${sql.slice(0, 120)}`);
  },
};
pool.connect = quotaConnect(pool.query);

// ---- app, mounted as server.js mounts it ----------------------------------------------------
const SERVER = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const mountLine = (prefix) => {
  const start = SERVER.indexOf(`app.use('${prefix}',`);
  assert.notEqual(start, -1, `server.js no longer mounts middleware on ${prefix}`);
  return SERVER.slice(start, SERVER.indexOf('\n', start));
};

let lastLocals = null;
const app = express();
app.use((_req, res, next) => { res.on('finish', () => { lastLocals = { ...res.locals }; }); next(); });
app.use(express.json());
app.use('/api', (req, _res, next) => { req.auth = { oid: req.get('X-Test-User') }; next(); });
new Function(
  'app', 'pool', 'aiGenerationLimiter', 'aiLimiter', 'studyLimiter', 'aiLogger', 'checkQuota',
  ['/api/questions/chatgpt', '/api/labguides/chatgpt', '/api/topics/chatgpt', '/api/compute-similarity'].map(mountLine).join('\n'),
)(app, pool, aiGenerationLimiter, aiLimiter, studyLimiter, (_req, _res, next) => next(), checkQuota);
app.use('/api', similarity(pool));
app.use('/api/admin/topics', adminTopicsMerge(pool, aiLimiter));
newQuestion(app, pool);
newLabGuide(app, pool);
newTopic(app, pool);

let base;
let server;
const ready = listenForFetch(app).then((listening) => { server = listening; base = server.address().port; });
test.after(async () => { await ready; server.close(); });

const settle = () => new Promise((resolve) => setImmediate(() => setImmediate(resolve)));

async function post(route, user, body) {
  await ready;
  const res = await fetch(`http://127.0.0.1:${base}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Test-User': user },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  const json = await res.json().catch(() => ({}));
  await settle();
  return { status: res.status, body: json, remaining: res.headers.get('ratelimit-remaining') };
}

// node:http rather than fetch: fetch adds `Cache-Control: no-cache` to a conditional
// request, which makes Express treat it as stale and answer 200.
async function get(route, user, headers = {}) {
  await ready;
  const res = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: base, path: route, headers: { 'X-Test-User': user, ...headers } }, resolve).on('error', reject);
  });
  let text = '';
  for await (const chunk of res) text += chunk;
  await settle();
  return { status: res.statusCode, body: text ? JSON.parse(text) : {}, remaining: res.headers['ratelimit-remaining'] };
}

const DAILY_LIMIT = /Daily limit of 10 reached/;

// ---- topic generation -----------------------------------------------------------------------

test('topic generation charges a 409 exact_match given after the model call', async () => {
  model.reply = { officialName: EXISTING.name, belongsInThisGroup: true };
  const before = paid.responses;
  for (let i = 0; i < 10; i++) {
    const r = await post('/api/topics/chatgpt', 'topic-exact', { topicName: 'aws saa', groupId: 2, groupName: 'AWS' });
    assert.equal(r.status, 409);
    assert.equal(r.body.warning, 'exact_match');
  }
  assert.equal(paid.responses - before, 10, 'the model was called for every request');
  assert.equal(rows('topic-exact', 'topic_generation'), 10, 'one quota row per request');
  const next = await post('/api/topics/chatgpt', 'topic-exact', { topicName: 'aws saa', groupId: 2, groupName: 'AWS' });
  assert.equal(next.status, 429);
  assert.match(next.body.error, DAILY_LIMIT);
  assert.equal(rows('topic-exact', 'topic_generation'), 10, 'the quota refusal adds no row');
  assert.equal(paid.responses - before, 10, 'and calls no model');
  const after = await post('/api/topics/chatgpt', 'topic-exact', { topicName: '', groupId: 2 });
  assert.equal(after.remaining, String(30 - 11), 'the limiter kept the 10 charged requests and gave back the quota refusal');
});

test('topic generation charges a 409 similar_topics given after the model and embedding calls', async () => {
  model.reply = { officialName: 'Existing Topik', belongsInThisGroup: true };
  embed = async () => { paid.embeddings++; return [1, 0, 0]; };
  const before = { responses: paid.responses, embeddings: paid.embeddings };
  let last;
  for (let i = 0; i < 3; i++) {
    last = await post('/api/topics/chatgpt', 'topic-similar', { topicName: 'Existing Topik', groupId: 2, groupName: 'AWS' });
    assert.equal(last.status, 409);
    assert.equal(last.body.warning, 'similar_topics');
  }
  assert.equal(paid.responses - before.responses, 3);
  assert.equal(paid.embeddings - before.embeddings, 3);
  assert.equal(rows('topic-similar', 'topic_generation'), 3);
  assert.equal(last.remaining, String(30 - 3), 'the limiter kept every hit');
});

test('topic generation charges a 409 wrong_group given after the model call', async () => {
  model.reply = { officialName: 'Brand New', belongsInThisGroup: false, suggestedDomain: 'Cloud', suggestedGroup: 'Azure' };
  embed = async () => { paid.embeddings++; return [0, 1, 0]; };
  let last;
  for (let i = 0; i < 3; i++) {
    last = await post('/api/topics/chatgpt', 'topic-wrong-group', { topicName: 'Brand New', groupId: 2, groupName: 'AWS' });
    assert.equal(last.status, 409);
    assert.equal(last.body.warning, 'wrong_group');
  }
  assert.equal(rows('topic-wrong-group', 'topic_generation'), 3);
  assert.equal(last.remaining, String(30 - 3));
});

test('topic generation charges a request whose model call rejects', async () => {
  model.reject = Object.assign(new Error('upstream failure'), { status: 500 });
  const before = paid.responses;
  try {
    let last;
    for (let i = 0; i < 3; i++) {
      last = await post('/api/topics/chatgpt', 'topic-model-rejects', { topicName: 'Rejected Topic', groupId: 2, groupName: 'AWS' });
      assert.equal(last.status, 500);
      assert.deepEqual(last.body, { error: 'AI service error' });
    }
    assert.equal(paid.responses - before, 3, 'the model was called for every request');
    assert.equal(rows('topic-model-rejects', 'topic_generation'), 3, 'one quota row per request');
    assert.equal(last.remaining, String(30 - 3), 'the limiter kept every hit');
  } finally {
    model.reject = null;
  }
});

test('topic generation answers a typed name that matches an existing topic with 409 exact_match before the model call, free', async () => {
  const before = paid.responses;
  let last;
  for (let i = 0; i < 2; i++) {
    last = await post('/api/topics/chatgpt', 'topic-typed-exact', { topicName: ` ${EXISTING.name} `, groupId: 2, groupName: 'AWS' });
    assert.equal(last.status, 409);
    assert.deepEqual(last.body, { warning: 'exact_match', topic: EXISTING });
  }
  assert.equal(paid.responses - before, 0, 'no model call');
  assert.equal(rows('topic-typed-exact', 'topic_generation'), 0, 'no quota row');
  assert.equal(last.remaining, String(30 - 1), 'the limiter gave the first hit back');
});

test('topic generation answers a missing topic name with 400, free', async () => {
  let last;
  for (let i = 0; i < 2; i++) {
    last = await post('/api/topics/chatgpt', 'topic-400', { topicName: '', groupId: 2 });
    assert.equal(last.status, 400);
  }
  assert.equal(rows('topic-400', 'topic_generation'), 0);
  assert.equal(last.remaining, String(30 - 1));
});

test('topic generation charges a created topic', async () => {
  model.reply = { officialName: 'Brand New', belongsInThisGroup: true };
  embed = async () => [0, 1, 0];
  const r = await post('/api/topics/chatgpt', 'topic-created', { topicName: 'Brand New', groupId: 2, groupName: 'AWS' });
  assert.equal(r.status, 200);
  assert.equal(r.body.newTopic.name, 'Brand New');
  assert.equal(rows('topic-created', 'topic_generation'), 1);
});

test('a paused topic request is a free 503: no query by the route, no model call, no topic', async () => {
  model.reply = { officialName: 'While Paused', belongsInThisGroup: true };
  embed = async () => { paid.embeddings++; return [0, 1, 0]; };
  const before = { responses: paid.responses, embeddings: paid.embeddings };
  const query = pool.query;
  const seen = [];
  pool.query = (text, params) => { seen.push(text); return query(text, params); };
  process.env[PAUSE_ENV] = 'true';
  let last;
  try {
    for (let i = 0; i < 2; i++) {
      last = await post('/api/topics/chatgpt', 'topic-paused', { topicName: 'While Paused', groupId: 2, groupName: 'AWS' });
      assert.equal(last.status, 503);
      assert.deepEqual(last.body, { error: TOPIC_PAUSED_MESSAGE, code: 'generation_paused' });
    }
  } finally {
    delete process.env[PAUSE_ENV];
    pool.query = query;
  }
  assert.equal(paid.responses - before.responses, 0, 'no model call');
  assert.equal(paid.embeddings - before.embeddings, 0, 'no embedding');
  assert.deepEqual(seen.filter((sql) => /\btopics\b|\bfeedback\b/i.test(sql)), [], 'the route neither read nor wrote a topic');
  assert.equal(rows('topic-paused', 'topic_generation'), 0, 'the quota row is given back');
  assert.equal(last.remaining, String(30 - 1), 'the limiter gave the first hit back');

  const resumed = await post('/api/topics/chatgpt', 'topic-paused', { topicName: 'While Paused', groupId: 2, groupName: 'AWS' });
  assert.equal(resumed.status, 200, 'switched off, the same request creates the topic');
  assert.equal(rows('topic-paused', 'topic_generation'), 1);
});

// ---- compute-similarity --------------------------------------------------------------------

test('compute-similarity charges a 500 given after an embedding call', async () => {
  embed = async (text) => {
    if (text === 'rejected input') {
      const err = new Error('input rejected');
      err.status = 400;
      throw err;
    }
    paid.embeddings++;
    return [1, 0, 0];
  };
  const before = paid.embeddings;
  for (let i = 0; i < 60; i++) {
    const r = await post('/api/compute-similarity', 'sim-500', { text1: 'an answer', text2: 'rejected input' });
    assert.equal(r.status, 500);
  }
  assert.equal(paid.embeddings - before, 60, 'one embedding was made per request');
  const over = await post('/api/compute-similarity', 'sim-500', { text1: 'an answer', text2: 'rejected input' });
  assert.equal(over.status, 429);
  assert.match(over.body.error, /Too many requests/);
});

test('compute-similarity answers a missing text with 400, free', async () => {
  const before = paid.embeddings;
  let last;
  for (let i = 0; i < 2; i++) {
    last = await post('/api/compute-similarity', 'sim-400', { text1: 'only one' });
    assert.equal(last.status, 400);
  }
  assert.equal(paid.embeddings - before, 0);
  assert.equal(last.remaining, String(60 - 1));
});

// ---- lab guides ------------------------------------------------------------------------------

test('lab guide generation charges a 500 given after the model call', async () => {
  model.reply = null; // the model returns no text, so the route answers 500
  const before = paid.responses;
  let last;
  for (let i = 0; i < 3; i++) {
    last = await post('/api/labguides/chatgpt', 'lab-500', { topicAnswer: 'answer', topicId: 1 });
    assert.equal(last.status, 500);
  }
  assert.equal(paid.responses - before, 3);
  assert.equal(rows('lab-500', 'lab_guide'), 3);
  assert.equal(last.remaining, String(10 - 3));
});

test('an empty lab guide is a 500, and is not stored', async () => {
  model.reply = { html: '  ' };
  try {
    const res = await post('/api/labguides/chatgpt', 'lab-empty', { topicAnswer: 'answer', topicId: 1 });
    assert.equal(res.status, 500);
    assert.deepEqual(storedGuides, []);
  } finally {
    model.reply = null;
  }
});

test('lab guide generation charges a request whose model call rejects', async () => {
  model.reject = Object.assign(new Error('upstream failure'), { status: 500 });
  const before = paid.responses;
  try {
    let last;
    for (let i = 0; i < 3; i++) {
      last = await post('/api/labguides/chatgpt', 'lab-model-rejects', { topicAnswer: 'answer', topicId: 1 });
      assert.equal(last.status, 500);
      assert.deepEqual(last.body, { error: 'Internal server error' });
    }
    assert.equal(paid.responses - before, 3, 'the model was called for every request');
    assert.equal(rows('lab-model-rejects', 'lab_guide'), 3, 'one quota row per request');
    assert.equal(last.remaining, String(10 - 3), 'the limiter kept every hit');
  } finally {
    model.reject = null;
  }
});

test('lab guide generation answers an unknown question with 404 before the model call, free', async () => {
  const before = paid.responses;
  let last;
  for (let i = 0; i < 2; i++) {
    last = await post('/api/labguides/chatgpt', 'lab-404', { topicAnswer: 'answer', topicId: 404 });
    assert.equal(last.status, 404);
  }
  assert.equal(paid.responses - before, 0);
  assert.equal(rows('lab-404', 'lab_guide'), 0);
  assert.equal(last.remaining, String(10 - 1));
});

test('lab guide generation answers the free limit 402 before the model call, free', async () => {
  const before = paid.responses;
  process.env[PAYWALL_ENV] = 'true';
  try {
    let last;
    for (let i = 0; i < 2; i++) {
      last = await post('/api/labguides/chatgpt', 'lab-402', { topicAnswer: 'answer', topicId: 1, questionId: 3 });
      assert.equal(last.status, 402);
      assert.equal(last.body.error, 'daily_limit_reached');
    }
    assert.notEqual(lastLocals.paidCallStarted, true);
    assert.equal(paid.responses - before, 0);
    assert.equal(rows('lab-402', 'lab_guide'), 0, 'no quota row');
    assert.equal(last.remaining, String(10 - 1), 'the limiter gave the first hit back');
  } finally {
    delete process.env[PAYWALL_ENV];
  }
});

// ---- question generation ---------------------------------------------------------------------

test('question generation charges an answer of 304', async () => {
  const before = paid.questions;
  for (let i = 0; i < 10; i++) {
    const r = await get('/api/questions/chatgpt/generate/7', 'question-304', { 'If-None-Match': '*' });
    assert.equal(r.status, 304);
  }
  assert.equal(paid.questions - before, 10, 'a question was generated for every request');
  assert.equal(rows('question-304', 'question_generation'), 10, 'one quota row per request');
  const over = await get('/api/questions/chatgpt/generate/7', 'question-304');
  assert.equal(over.status, 429);
  assert.equal(rows('question-304', 'question_generation'), 10, 'the limiter refusal adds no row');
});

test('question generation marks its paid call; a paused request does not, and is free', async () => {
  const generated = await get('/api/questions/chatgpt/generate/7', 'question-mark');
  assert.equal(generated.status, 200);
  assert.equal(lastLocals.paidCallStarted, true, 'marked before generating');

  process.env[PAUSE_ENV] = 'true';
  try {
    const before = paid.questions;
    let last;
    for (let i = 0; i < 2; i++) {
      last = await get('/api/questions/chatgpt/generate/7', 'question-paused');
      assert.equal(last.status, 503);
    }
    assert.notEqual(lastLocals.paidCallStarted, true, 'a paused request is not marked');
    assert.equal(paid.questions - before, 0);
    assert.equal(rows('question-paused', 'question_generation'), 0, 'no quota row');
    assert.equal(last.remaining, String(10 - 1), 'the limiter gave the first hit back');
  } finally {
    delete process.env[PAUSE_ENV];
  }
});

// ---- admin topic-similarity typeahead (aiLimiter) --------------------------------------------

test('the admin topic-similarity route charges an error answered after its embedding call', async () => {
  embed = async () => {
    paid.embeddings++;
    const err = new Error('rate limited upstream');
    err.status = 429;
    throw err;
  };
  for (let i = 0; i < 30; i++) {
    const r = await get('/api/admin/topics/similar?name=abc', 'admin-user');
    assert.equal(r.status, 429);
    assert.match(r.body.error, /OpenAI rate limit/);
  }
  const over = await get('/api/admin/topics/similar?name=abc', 'admin-user');
  assert.equal(over.status, 429);
  assert.match(over.body.error, /Too many requests/, 'refused by the limiter, not the route');
});
