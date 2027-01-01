const http = require('node:http');
const net = require('node:net');
const { EventEmitter, once } = require('node:events');
const express = require('express');
const { markPaidCallStarted } = require('./paidCall');
const { listenForFetch } = require('../functions/listenForFetch.testutil');

// Test support for requests whose connection closes before the response ends.
// Not a test file itself (node --test does not match *.testutil.js).
//
// startApp() builds a real express app on a free port: express.json(), a stand-in
// for `app.use('/api', auth)`, then whatever `mount(app)` adds, then a final handler on
// `method path`. The final handler works like a route waiting on a slow upstream call:
// for a request sent by closeEarly() or pipelineAndClose(), it announces that it has
// started, waits until the connection's socket has closed, and only then writes its
// answer. That fixes the order of events instead of racing a timer:
//
//   handler starts -> client destroys its socket -> server sees the close -> handler writes
//
// Request headers the final handler reads:
//   X-Status     the answer's status (default 200)
//   X-Paid-Call  when set, the handler calls markPaidCallStarted(res) before answering

let seq = 0;
const settle = () => new Promise((resolve) => setImmediate(() => setImmediate(resolve)));

async function startApp({ method, path, mount }) {
  const events = new EventEmitter();
  const stats = { handlerRuns: 0, closedBeforeWrite: 0 };

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.auth = { oid: req.get('X-Test-User') }; next(); });
  mount(app);
  app[method](path, async (req, res) => {
    stats.handlerRuns++;
    if (req.get('X-Paid-Call')) markPaidCallStarted(res);
    const id = req.get('X-Close-Early');
    if (id) {
      const { socket } = req;
      const gone = socket.destroyed ? Promise.resolve() : once(socket, 'close');
      events.emit(`started:${id}`);
      await gone;
      // The connection is gone and nothing has been written: this answer cannot finish.
      if (socket.destroyed && !res.writableEnded) stats.closedBeforeWrite++;
    }
    res.status(Number(req.get('X-Status') || 200)).json({ ok: true });
    if (id) events.emit(`written:${id}`);
  });

  const server = await listenForFetch(app);
  const { port } = server.address();
  const body = method === 'post' ? JSON.stringify({}) : null;

  const headersFor = (user, headers) => ({
    'X-Test-User': user,
    ...(body && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }),
    ...headers,
  });

  // An ordinary request that waits for its response. Resolves { status, body, headers }.
  async function send({ user, headers = {} }) {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: method.toUpperCase(),
      headers: headersFor(user, headers),
      body: body ?? undefined,
      signal: AbortSignal.timeout(10_000),
    });
    await settle();
    return { status: res.status, body: await res.json().catch(() => ({})), headers: res.headers };
  }

  // A request whose client destroys the socket once `closeWhen(id)` resolves (by default:
  // once the final handler has started). Resolves after the handler has written its answer
  // and listeners have run, with { sawResponse: false }. If the middleware under test answers
  // before the handler starts, resolves with that answer: { sawResponse: true, status, body }.
  function closeEarly({ user, headers = {}, closeWhen }) {
    const id = String(++seq);
    return new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        path,
        method: method.toUpperCase(),
        agent: false,
        headers: headersFor(user, { ...headers, 'X-Close-Early': id }),
      });
      req.on('response', (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { text += chunk; });
        res.on('end', () => resolve({ sawResponse: true, status: res.statusCode, body: JSON.parse(text || '{}') }));
      });
      // Destroying the socket surfaces as an error on the client request; that is expected.
      req.on('error', () => {});
      events.once(`written:${id}`, () => settle().then(() => resolve({ sawResponse: false })));
      const trigger = closeWhen ? closeWhen(id) : once(events, `started:${id}`);
      trigger.then(() => req.destroy(), reject);
      req.end(body ?? undefined);
    });
  }

  // Several requests written back to back on one connection (HTTP/1.1 pipelining). The
  // client destroys the socket once every handler has started, and the promise resolves
  // after every handler has written its answer, with { bytesReceived }.
  async function pipelineAndClose({ users, headers = {} }) {
    const ids = users.map(() => String(++seq));
    const started = Promise.all(ids.map((id) => once(events, `started:${id}`)));
    const written = Promise.all(ids.map((id) => once(events, `written:${id}`)));
    const socket = net.connect(port, '127.0.0.1');
    socket.on('error', () => {});
    let bytesReceived = 0;
    socket.on('data', (chunk) => { bytesReceived += chunk.length; });
    await once(socket, 'connect');
    const text = ids.map((id, i) => {
      const lines = Object.entries(headersFor(users[i], { ...headers, 'X-Close-Early': id, Host: '127.0.0.1' }))
        .map(([k, v]) => `${k}: ${v}\r\n`).join('');
      return `${method.toUpperCase()} ${path} HTTP/1.1\r\n${lines}\r\n${body ?? ''}`;
    }).join('');
    socket.write(text);
    await started;
    socket.destroy();
    await written;
    await settle();
    return { bytesReceived };
  }

  const close = () => new Promise((resolve) => server.close(resolve));
  return { send, closeEarly, pipelineAndClose, stats, close };
}

module.exports = { startApp, settle };
