const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { feedbackLimiter, feedbackKeyGenerator, MAX_PER_WINDOW } = require('./feedbackLimiter');
const { startApp } = require('./closeEarly.testutil');

// Why this file exists: express-rate-limit's v8 validators do not throw — they
// console.error and the app keeps running — so a misconfigured limiter can boot and
// limit nothing. Only a 429 assertion proves a limiter works. (Issue #66.)
//
// Note this imports the REAL limiter instance that server.js mounts — not a
// reconstruction built from exported options. A reconstruction would still pass if
// server.js drifted to a different max.
//
// The limiter keeps its counts between tests, so each test uses a distinct user id
// to get a fresh bucket.

async function startServer() {
  const app = express();
  app.use(express.json());
  // Stands in for app.use('/api', auth): the limiter only needs req.auth.
  app.use((req, _res, next) => { req.auth = { oid: req.get('X-Test-User') }; next(); });
  app.post('/api/feedback', feedbackLimiter);
  app.post('/api/feedback', (req, res) => {
    // Stands in for the route's 400 guards, so skipFailedRequests can be exercised.
    if (req.body.reject) return res.status(400).json({ error: 'Invalid feedback type.' });
    res.json({ message: 'Feedback submitted. Thank you!' });
  });
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

// Consume the body before returning: skipFailedRequests decrements on the
// response's 'finish' event, and the next request must not race that.
async function send(url, user, body = {}) {
  const res = await fetch(`${url}/api/feedback`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Test-User': user },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

test('feedbackLimiter allows MAX_PER_WINDOW submissions, then 429s with a JSON { error } body', async () => {
  const { server, url } = await startServer();
  try {
    for (let i = 0; i < MAX_PER_WINDOW; i++) {
      assert.equal((await send(url, 'alice')).status, 200, `submission ${i + 1} should be allowed`);
    }
    const res = await send(url, 'alice');
    assert.equal(res.status, 429);
    // FeedbackButton renders body.error verbatim, so it must be a human sentence
    // carrying a real wait time — not "Too Many Requests".
    assert.match(res.body.error, /try again in about \d+ minutes?/);
  } finally { server.close(); }
});

// The whole point of keying on the user: one noisy account must not throttle
// everyone sharing an office NAT or a corporate egress IP.
test('feedbackLimiter buckets per user, not per IP', async () => {
  const { server, url } = await startServer();
  try {
    for (let i = 0; i < MAX_PER_WINDOW; i++) await send(url, 'bob');
    assert.equal((await send(url, 'bob')).status, 429, 'bob is over his budget');
    assert.equal((await send(url, 'carol')).status, 200, 'carol shares an IP but has her own budget');
  } finally { server.close(); }
});

// A user must never be locked out by the server's own faults or by a rejected
// payload. Only successful submissions spend the budget.
test('feedbackLimiter does not charge rejected requests against the budget', async () => {
  const { server, url } = await startServer();
  try {
    for (let i = 0; i < MAX_PER_WINDOW * 2; i++) {
      assert.equal((await send(url, 'dave', { reject: true })).status, 400);
    }
    for (let i = 0; i < MAX_PER_WINDOW; i++) {
      assert.equal((await send(url, 'dave')).status, 200, 'dave keeps his full budget');
    }
  } finally { server.close(); }
});

// The route inserts the row whether or not the client is still connected, so a
// submission whose connection closes before the response ends is counted.
test('feedbackLimiter counts a submission whose connection closes before the response ends', async () => {
  const app = await startApp({
    method: 'post',
    path: '/api/feedback',
    mount: (a) => a.post('/api/feedback', feedbackLimiter),
  });
  try {
    for (let i = 0; i < MAX_PER_WINDOW; i++) {
      const r = await app.closeEarly({ user: 'erin' });
      assert.equal(r.sawResponse, false, `submission ${i + 1}: the client received no response`);
    }
    assert.equal(app.stats.handlerRuns, MAX_PER_WINDOW, 'the handler ran for every submission');
    assert.equal(app.stats.closedBeforeWrite, MAX_PER_WINDOW);
    assert.equal((await app.send({ user: 'erin' })).status, 429);
  } finally { await app.close(); }
});

// Guards the exact shape of #66: the key MUST be a string. server.js:52 returns the
// request OBJECT, which MemoryStore then uses as a Map key — so every request lands
// in its own bucket and the limiter never fires.
test('feedbackKeyGenerator returns a stable string key, falling back to the IP', () => {
  assert.equal(feedbackKeyGenerator({ auth: { oid: 'oid-1' }, ip: '1.2.3.4' }), 'u:oid-1');
  assert.equal(feedbackKeyGenerator({ auth: { sub: 'sub-1' }, ip: '1.2.3.4' }), 'u:sub-1');
  assert.equal(feedbackKeyGenerator({ auth: { oid: 'oid-1', sub: 'sub-1' }, ip: '1.2.3.4' }), 'u:oid-1');
  assert.equal(feedbackKeyGenerator({ auth: {}, ip: '1.2.3.4' }), '1.2.3.4');
  assert.equal(typeof feedbackKeyGenerator({ ip: '1.2.3.4' }), 'string');
});

// express-rate-limit downgrades every config error to a console.error and keeps
// serving. If the limiter's config were invalid, nothing else in CI would notice.
test('feedbackLimiter constructs with no express-rate-limit validation errors', () => {
  const seen = [];
  const original = console.error;
  console.error = (...m) => seen.push(m.join(' '));
  try {
    // Re-require through a fresh module registry entry to re-run construction.
    delete require.cache[require.resolve('./feedbackLimiter')];
    require('./feedbackLimiter');
  } finally {
    console.error = original;
  }
  assert.equal(
    seen.filter((m) => /ERR_ERL|ValidationError/.test(m)).length,
    0,
    `express-rate-limit reported a config problem: ${seen.join(' | ')}`,
  );
});
