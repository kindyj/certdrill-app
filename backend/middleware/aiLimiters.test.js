const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const {
  keyGenerator,
  aiGenerationLimiter,
  aiLimiter,
  studyLimiter,
  adminAiLimiter,
  adminWriteLimiter,
} = require('./aiLimiters');
const { startApp } = require('./closeEarly.testutil');

// Why this file exists: express-rate-limit's v8 validators NEVER throw — they
// console.error and the app keeps running — so a misconfigured limiter boots clean,
// passes lint, and silently does nothing. That is exactly how issue #66 shipped:
// server.js passed a request OBJECT where ipKeyGenerator expects an IP string, so
// every request landed in its own bucket and NEITHER AI limiter ever fired in prod.
// "The server booted" is not evidence a limiter works. Only a 429 assertion is.
//
// These import the REAL limiter instances server.js mounts — not a reconstruction
// from exported options, which would still pass if server.js drifted to a new max.
// Each limiter keeps its counts between tests, so every test uses a distinct user
// id to get a fresh bucket.

async function startServer(routePath, limiter) {
  const app = express();
  app.use(express.json());
  // Stands in for app.use('/api', auth): the limiter only needs req.auth.
  app.use((req, _res, next) => { req.auth = { oid: req.get('X-Test-User') }; next(); });
  app.post(routePath, limiter, (req, res) => {
    // `reject` stands in for a downstream failure (OpenAI 5xx / a 4xx) so
    // skipFailedRequests can be exercised.
    if (req.body.reject) return res.status(500).json({ error: 'upstream failed' });
    res.json({ ok: true });
  });
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}${routePath}` };
}

// Consume the body before returning: skipFailedRequests decrements on the response's
// 'finish' event, and the next request must not race that.
async function send(url, user, body = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Test-User': user },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

// Table-drives the three limiters at their real, mounted caps. If someone changes a
// max in aiLimiters.js, update the number here — that is the point.
const LIMITERS = [
  { name: 'aiGenerationLimiter', max: 10, limiter: aiGenerationLimiter, path: '/api/questions/chatgpt' },
  { name: 'aiLimiter', max: 30, limiter: aiLimiter, path: '/api/topics/chatgpt' },
  { name: 'studyLimiter', max: 60, limiter: studyLimiter, path: '/api/compute-similarity' },
];

// The two admin limiters charge on ADMISSION (skipFailedRequests: false), so they are
// table-driven separately — the shared `does not charge failed requests` case above
// asserts the OPPOSITE behaviour and is correct only for the study-path limiters.
const ADMISSION_LIMITERS = [
  { name: 'adminAiLimiter', max: 10, limiter: adminAiLimiter, path: '/api/admin/check-validity' },
  { name: 'adminWriteLimiter', max: 30, limiter: adminWriteLimiter, path: '/api/admin/topics/1' },
];

for (const { name, max, limiter, path } of LIMITERS) {
  test(`${name} allows ${max} requests, then 429s the (max+1)th`, async () => {
    const { server, url } = await startServer(path, limiter);
    try {
      for (let i = 0; i < max; i++) {
        assert.equal((await send(url, `${name}-user`)).status, 200, `request ${i + 1} should pass`);
      }
      const over = await send(url, `${name}-user`);
      assert.equal(over.status, 429, `request ${max + 1} should be limited`);
      // The body carries a real wait time — FreeTextAnswerForm renders it verbatim.
      assert.match(over.body.error, /Too many requests\. Please try again in about \d+ minutes?\./);
    } finally { server.close(); }
  });

  test(`${name} buckets per user, not per IP`, async () => {
    const { server, url } = await startServer(path, limiter);
    try {
      for (let i = 0; i < max; i++) await send(url, `${name}-heavy`);
      assert.equal((await send(url, `${name}-heavy`)).status, 429, 'heavy user is over budget');
      assert.equal((await send(url, `${name}-fresh`)).status, 200, 'fresh user shares an IP but has its own budget');
    } finally { server.close(); }
  });

  // skipFailedRequests: a user must never be locked out of a paid endpoint because
  // the upstream (OpenAI) or our own handler failed. Only successful calls — the ones
  // that actually cost money — spend the budget.
  test(`${name} does not charge failed requests against the budget`, async () => {
    const { server, url } = await startServer(path, limiter);
    try {
      for (let i = 0; i < max + 5; i++) {
        assert.equal((await send(url, `${name}-fail`, { reject: true })).status, 500);
      }
      assert.equal((await send(url, `${name}-fail`)).status, 200, 'failed requests kept the budget intact');
    } finally { server.close(); }
  });

  test(`${name} does not charge requests answered with 400, 409 or 503`, async () => {
    const app = await startApp({ method: 'post', path, mount: (a) => a.use(path, limiter) });
    try {
      // A full budget's worth of each status, each on its own bucket: if any one of them
      // were charged, the 200 after it would be refused.
      for (const status of [400, 409, 503]) {
        const user = `${name}-${status}`;
        for (let i = 0; i < max; i++) {
          assert.equal((await app.send({ user, headers: { 'X-Status': String(status) } })).status, status);
        }
        assert.equal((await app.send({ user })).status, 200, `${max} answers of ${status} left the budget intact`);
      }
    } finally { await app.close(); }
  });

  test(`${name} charges a request answered with 400 or more after the route marked a paid call`, async () => {
    const app = await startApp({ method: 'post', path, mount: (a) => a.use(path, limiter) });
    try {
      const statuses = [409, 500, 503];
      for (let i = 0; i < max; i++) {
        const status = statuses[i % statuses.length];
        const headers = { 'X-Status': String(status), 'X-Paid-Call': '1' };
        assert.equal((await app.send({ user: `${name}-paid-error`, headers })).status, status);
      }
      const over = await app.send({ user: `${name}-paid-error` });
      assert.equal(over.status, 429, 'the budget is spent');
    } finally { await app.close(); }
  });

  // The handler runs to completion whether or not the client is still connected, so a
  // request whose connection closes before the response ends spends the budget like any
  // other admitted request.
  test(`${name} counts a request whose connection closes before the response ends`, async () => {
    const app = await startApp({ method: 'post', path, mount: (a) => a.use(path, limiter) });
    try {
      for (let i = 0; i < max; i++) {
        const r = await app.closeEarly({ user: `${name}-close-early` });
        assert.equal(r.sawResponse, false, `request ${i + 1}: the client received no response`);
      }
      assert.equal(app.stats.handlerRuns, max, 'the handler ran for every request');
      assert.equal(app.stats.closedBeforeWrite, max, 'every response closed before the handler wrote');
      const over = await app.closeEarly({ user: `${name}-close-early` });
      assert.equal(over.status, 429, `request ${max + 1} is refused before the handler runs`);
      assert.match(over.body.error, /Too many requests/);
      assert.equal(app.stats.handlerRuns, max);
    } finally { await app.close(); }
  });
}

test('a request whose connection closes before the response ends stays counted when the handler then answers with an error', async () => {
  const path = '/api/labguides/chatgpt';
  const app = await startApp({ method: 'post', path, mount: (a) => a.use(path, aiGenerationLimiter) });
  try {
    for (let i = 0; i < 10; i++) {
      const r = await app.closeEarly({ user: 'close-then-500', headers: { 'X-Status': '500' } });
      assert.equal(r.sawResponse, false);
    }
    assert.equal(app.stats.closedBeforeWrite, 10);
    assert.equal((await app.send({ user: 'close-then-500' })).status, 429);
  } finally { await app.close(); }
});

// The admin limiters guard paid work that has already happened by the time the response
// is written, so they charge on admission and keep the hit for an error answer. The
// handler below returns 500 after doing its "work", which is the shape of
// adminQuestions.js:35-44 (paid call, then a JSON.parse that can throw).
for (const { name, max, limiter, path } of ADMISSION_LIMITERS) {
  test(`${name} allows ${max} requests, then 429s the (max+1)th`, async () => {
    const { server, url } = await startServer(path, limiter);
    try {
      for (let i = 0; i < max; i++) {
        assert.equal((await send(url, `${name}-user`)).status, 200, `request ${i + 1} should pass`);
      }
      const over = await send(url, `${name}-user`);
      assert.equal(over.status, 429, `request ${max + 1} should be limited`);
      assert.match(over.body.error, /Too many requests\. Please try again in about \d+ minutes?\./);
    } finally { server.close(); }
  });

  test(`${name} buckets per user, not per IP`, async () => {
    const { server, url } = await startServer(path, limiter);
    try {
      for (let i = 0; i < max; i++) await send(url, `${name}-heavy`);
      assert.equal((await send(url, `${name}-heavy`)).status, 429, 'heavy user is over budget');
      assert.equal((await send(url, `${name}-fresh`)).status, 200, 'fresh user has its own budget');
    } finally { server.close(); }
  });

  test(`${name} counts a request whose connection closes before the response ends`, async () => {
    const app = await startApp({ method: 'post', path, mount: (a) => a.use(path, limiter) });
    try {
      for (let i = 0; i < max; i++) {
        assert.equal((await app.closeEarly({ user: `${name}-close-early` })).sawResponse, false);
      }
      assert.equal(app.stats.closedBeforeWrite, max);
      assert.equal((await app.send({ user: `${name}-close-early` })).status, 429);
    } finally { await app.close(); }
  });

  test(`${name} DOES charge failed requests — the money is already spent`, async () => {
    const { server, url } = await startServer(path, limiter);
    try {
      for (let i = 0; i < max; i++) {
        assert.equal((await send(url, `${name}-fail`, { reject: true })).status, 500);
      }
      const over = await send(url, `${name}-fail`, { reject: true });
      assert.equal(over.status, 429, 'a run of failures must still exhaust the budget');
    } finally { server.close(); }
  });
}

// Guards the exact shape of #66: the key MUST be a string. The old server.js
// returned the request OBJECT, which MemoryStore then used as a Map key — so every
// request landed in its own bucket and the limiter never fired.
test('keyGenerator returns a stable string key, falling back to the IP', () => {
  assert.equal(keyGenerator({ auth: { oid: 'oid-1' }, ip: '1.2.3.4' }), 'u:oid-1');
  assert.equal(keyGenerator({ auth: { sub: 'sub-1' }, ip: '1.2.3.4' }), 'u:sub-1');
  assert.equal(keyGenerator({ auth: { oid: 'oid-1', sub: 'sub-1' }, ip: '1.2.3.4' }), 'u:oid-1');
  assert.equal(keyGenerator({ auth: {}, ip: '1.2.3.4' }), '1.2.3.4');
  assert.equal(typeof keyGenerator({ ip: '1.2.3.4' }), 'string');
});

// express-rate-limit downgrades every config error to a console.error and keeps
// serving. If any limiter's config were invalid, nothing else in CI would notice.
test('aiLimiters construct with no express-rate-limit validation errors', () => {
  const seen = [];
  const original = console.error;
  console.error = (...m) => seen.push(m.join(' '));
  try {
    delete require.cache[require.resolve('./aiLimiters')];
    require('./aiLimiters');
  } finally {
    console.error = original;
  }
  assert.equal(
    seen.filter((m) => /ERR_ERL|ValidationError/.test(m)).length,
    0,
    `express-rate-limit reported a config problem: ${seen.join(' | ')}`,
  );
});
