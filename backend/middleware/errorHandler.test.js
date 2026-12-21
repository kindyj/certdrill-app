const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { once } = require('events');
const { spawn } = require('child_process');

// An error in a route handler, thrown or rejected, sync or async, becomes an error response
// and the server keeps serving.
//
// server.js calls app.listen() on require, so it cannot be imported by a test. These tests
// lift its literal lines instead: the process-level crash handlers, the express-async-errors
// require, the errorHandler import, and the error-handling middleware at the end of the
// stack. They run in a child process next to routes that throw, so each test can check that
// the process, with server.js's process-level handlers installed, keeps running.
//
// Requests use node:http rather than fetch, which refuses some ports listen(0) can return.

const BACKEND = path.join(__dirname, '..');
const SERVER = fs.readFileSync(path.join(BACKEND, 'server.js'), 'utf8').replace(/\r\n/g, '\n');

// The whole line of server.js containing `needle`, or '' when there is none. A missing line
// fails the presence tests below, and the behaviour tests then fail on their own terms.
function lineWith(needle) {
  const at = SERVER.indexOf(needle);
  if (at === -1) return '';
  return SERVER.slice(SERVER.lastIndexOf('\n', at) + 1, SERVER.indexOf('\n', at));
}

// The uncaughtException and unhandledRejection handlers at the top of server.js.
function crashHandlers() {
  const start = SERVER.indexOf("process.on('uncaughtException'");
  const rejection = SERVER.indexOf("process.on('unhandledRejection'");
  assert.notEqual(start, -1, 'server.js no longer handles uncaughtException');
  assert.notEqual(rejection, -1, 'server.js no longer handles unhandledRejection');
  return SERVER.slice(start, SERVER.indexOf('\n});', rejection) + '\n});'.length);
}

// Every error-handling middleware: from the first `app.use((err, ...` to `const PORT`.
function errorMiddleware() {
  const start = SERVER.indexOf('app.use((err, req, res, next) =>');
  const end = SERVER.indexOf('\nconst PORT');
  assert.notEqual(start, -1, 'server.js no longer has the 401 error handler');
  assert.ok(end > start, 'could not find the end of the error-handling middleware');
  return SERVER.slice(start, end);
}

const CHILD = [
  crashHandlers(),
  "const express = require('express');",
  lineWith("require('express-async-errors')"),
  lineWith("require('./middleware/errorHandler')"),
  `
const app = express();
app.use(express.json());
app.get('/ok', (req, res) => res.json({ ok: true }));
app.get('/sync', () => { throw new Error('thrown synchronously'); });
app.get('/async-before-await', async () => { throw new Error('thrown before an await'); });
app.get('/async-after-await', async () => {
    await new Promise((resolve) => setImmediate(resolve));
    throw new Error('thrown after an await');
});
const router = express.Router();
router.get('/in-router', async () => { await null; throw new Error('thrown in a mounted router'); });
app.use('/api', router);
app.get('/middleware',
    async () => { await null; throw new Error('thrown in middleware'); },
    (req, res) => res.json({ reached: true }));
app.get('/rejects-non-error', () => Promise.reject('rejected with a plain string'));
app.get('/jwt', async () => {
    await null;
    const err = new Error('jwt expired');
    err.name = 'UnauthorizedError';
    throw err;
});
app.get('/upstream-status', async () => {
    await null;
    const err = new Error('an upstream API answered 401');
    err.status = 401;
    throw err;
});
app.post('/echo', (req, res) => res.json(req.body));
app.get('/after-response', async (req, res) => {
    res.json({ sent: true });
    await null;
    throw new Error('thrown after the response');
});
`,
  errorMiddleware(),
  "const server = app.listen(0, '127.0.0.1', () => console.log('LISTENING ' + server.address().port));",
].join('\n');

let child;
let port;
let output = ''; // the child's stdout and stderr together

before(async () => {
  child = spawn(process.execPath, ['-e', CHILD], {
    cwd: BACKEND,
    // Express's default handler logs an error unless NODE_ENV is 'test'; pinned so the
    // after-response test does not depend on the environment the suite runs in.
    env: { ...process.env, NODE_ENV: 'production' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { output += chunk; });
  port = await new Promise((resolve, reject) => {
    child.stdout.on('data', (chunk) => {
      output += chunk;
      const listening = /LISTENING (\d+)/.exec(output);
      if (listening) resolve(Number(listening[1]));
    });
    child.once('exit', (code) => reject(new Error(`the server exited with code ${code} before listening:\n${output}`)));
  });
});

after(() => { child.kill(); });

function request(method, urlPath, { body, contentType } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: urlPath,
      agent: false, // a fresh connection each time, so one the server closed is never reused
      headers: contentType ? { 'Content-Type': contentType } : {},
      timeout: 5000,
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('no answer within 5 s')));
    req.on('error', reject);
    req.end(body);
  });
}

// A request whose failure message says whether the server process died.
async function call(method, urlPath, options) {
  try {
    return await request(method, urlPath, options);
  } catch (err) {
    if (child.exitCode === null) {
      await Promise.race([once(child, 'exit'), new Promise((resolve) => setTimeout(resolve, 1000))]);
    }
    throw new Error(`${method} ${urlPath} failed (${err.message}); server exit code ${child.exitCode}\n${output}`, { cause: err });
  }
}

async function assertStillServing() {
  assert.equal(child.exitCode, null, `the server exited with code ${child.exitCode}:\n${output}`);
  const res = await call('GET', '/ok');
  assert.equal(res.status, 200, 'the server answers the next request');
}

async function outputIncludes(text) {
  const deadline = Date.now() + 2000;
  while (!output.includes(text) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return output.includes(text);
}

const INTERNAL_ERROR = { error: 'Internal server error.' };

for (const [route, message] of [
  ['/sync', 'thrown synchronously'],
  ['/async-before-await', 'thrown before an await'],
  ['/async-after-await', 'thrown after an await'],
  ['/api/in-router', 'thrown in a mounted router'],
  ['/middleware', 'thrown in middleware'],
  ['/rejects-non-error', 'rejected with a plain string'],
]) {
  test(`GET ${route} answers 500 with a generic body, logs the error, and the server keeps serving`, async () => {
    const res = await call('GET', route);
    assert.equal(res.status, 500);
    assert.deepEqual(JSON.parse(res.text), INTERNAL_ERROR);
    assert.ok(await outputIncludes(message), `the log carries "${message}"`);
    await assertStillServing();
  });
}

test('an UnauthorizedError still answers 401 from the auth error handler', async () => {
  const res = await call('GET', '/jwt');
  assert.equal(res.status, 401);
  assert.deepEqual(JSON.parse(res.text), { error: 'Invalid or missing authentication token.' });
  await assertStillServing();
});

test('an error carrying a status from an upstream call answers 500, not that status', async () => {
  const res = await call('GET', '/upstream-status');
  assert.equal(res.status, 500);
  assert.deepEqual(JSON.parse(res.text), INTERNAL_ERROR);
  await assertStillServing();
});

test('a request body that is not valid JSON still answers 400', async () => {
  const res = await call('POST', '/echo', { body: '{"unterminated":', contentType: 'application/json' });
  assert.equal(res.status, 400);
  assert.deepEqual(JSON.parse(res.text), { error: 'Bad Request' });
  await assertStillServing();
});

test('an error after the response was sent is logged without a second answer, and the server keeps serving', async () => {
  // Express closes the connection in this case, so the client may or may not see the body.
  await request('GET', '/after-response').catch(() => {});
  assert.ok(await outputIncludes('thrown after the response'), 'the error is logged');
  await assertStillServing();
  assert.doesNotMatch(output, /ERR_HTTP_HEADERS_SENT/, 'no attempt to answer a response already sent');
});

test('server.js requires express-async-errors before it creates the app', () => {
  const required = SERVER.indexOf("require('express-async-errors')");
  assert.notEqual(required, -1, 'server.js no longer requires express-async-errors');
  // It wraps each handler as it is registered, so a route added before it loads is not covered.
  assert.ok(required < SERVER.indexOf('express()'), 'the require comes before express()');
});

test('errorHandler is the last middleware server.js registers', () => {
  const mounted = SERVER.indexOf('app.use(errorHandler);');
  assert.notEqual(mounted, -1, 'server.js no longer mounts errorHandler');
  const rest = SERVER.slice(mounted + 'app.use(errorHandler);'.length);
  assert.doesNotMatch(rest, /\bapp\.(?!listen\b)\w+\(|require\('\.\/routes\//,
    'nothing is registered after errorHandler');
});
