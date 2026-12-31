const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { createRequire } = require('node:module');

// The 404 for a path with an empty segment, through server.js's own lines.
//
// server.js listens when it is loaded, so its text is run here instead, from the first
// require to just before it listens, with the real middleware and the real routes. What
// stands in for something outside the process: the database pool, the scheduler, the token
// check, .env, and the Stripe, Claude, OpenAI and push clients.

const BACKEND = path.join(__dirname, '..');
const SERVER_FILE = path.join(BACKEND, 'server.js');
const serverRequire = createRequire(SERVER_FILE);

const NOT_FOUND = { error: 'Not found.' };

// ---- stand-ins, installed before any route is loaded ----------------------------------------
const {
    installFakeStripe, withStripeEnv, makeEvent, deliver, listen,
} = require('../routes/stripeWebhook.testutil');
installFakeStripe();
const { installFakeClaude, response } = require('../functions/claudeSdk.testutil');

const stub = (request, exports) => {
    const file = serverRequire.resolve(request);
    require.cache[file] = { id: file, filename: file, loaded: true, exports };
};

// How often each limited route's own work ran.
const ran = { similarity: 0, moderation: 0, feedback: 0, validity: 0 };

const claude = installFakeClaude();
claude.reply = async () => {
    ran.validity += 1;
    return response({ Question_validity: 95, Answer_validity: 95, Explanation: '', Correct_answer: 'a', docs_url: '' });
};

class FakeOpenAI {
    constructor() {
        this.moderations = { create: async () => { ran.moderation += 1; return { results: [{ flagged: false }] }; } };
    }
}
stub('openai', Object.assign(FakeOpenAI, { default: FakeOpenAI, OpenAI: FakeOpenAI }));
stub('./functions/getEmbeddingsFromOpenAI', async () => { ran.similarity += 0.5; return [1, 0]; }); // two per request

const MIGRATIONS = fs.readdirSync(path.join(BACKEND, 'migrations'))
    .filter((f) => f.endsWith('.js')).map((f) => ({ name: f.replace(/\.js$/, '') }));
const DAILY = { id: 5, question_text: 'the daily question', options: '[]', incorrect_explanations: '[]' };

class FakePool {
    on() {}

    async query(text, params, callback) {
        const done = typeof params === 'function' ? params : callback;
        const result = { rows: this.answer(text.replace(/\s+/g, ' ').trim()) };
        if (done) done(null, result);
        return result;
    }

    answer(sql) {
        if (sql === 'SELECT NOW()') return [{ now: new Date() }];
        if (sql === 'SELECT 1') return [{ '?column?': 1 }];
        if (/^SELECT name FROM pgmigrations/.test(sql)) return MIGRATIONS;
        if (/FROM user_roles/.test(sql)) return [{ '?column?': 1 }];
        if (/^INSERT INTO users/.test(sql)) return [{ id: 1 }];
        if (/^INSERT INTO feedback/.test(sql)) { ran.feedback += 1; return []; }
        if (/^INSERT INTO question_comments/.test(sql)) return [{ id: 1 }];
        if (/^SELECT q\.id, q\.question_text, q\.correct_answer, t\.name AS topic_name/.test(sql)) {
            return [{ id: 7, question_text: 'q', correct_answer: 'a', topic_name: 't' }];
        }
        if (/^UPDATE questions SET last_validated/.test(sql)) return [];
        if (/^SELECT q\.id, q\.question_text, q\.options/.test(sql)) return [DAILY];
        throw new Error(`fake pool does not understand: ${sql.slice(0, 120)}`);
    }
}
stub('pg', { Pool: FakePool });
stub('node-cron', { schedule() {} });
stub('dotenv', { config() {} });
stub('web-push', { setVapidDetails() {} }); // needs its keys at load time
// Refuses a request with no user the way express-jwt refuses one with no token.
stub('./middleware/auth', (req, _res, next) => {
    const oid = req.get('X-Test-User');
    if (!oid) return next(Object.assign(new Error('No authorization token was found'), { name: 'UnauthorizedError' }));
    req.auth = { oid };
    next();
});

// ---- server.js, up to where it listens --------------------------------------------------------
function serverApp() {
    const text = fs.readFileSync(SERVER_FILE, 'utf8').replace(/\r\n/g, '\n');
    const start = text.indexOf("require('dotenv').config();");
    const end = text.indexOf('\nconst PORT');
    assert.ok(start !== -1 && end > start, 'could not find the part of server.js to run');
    return new Function('require', `${text.slice(start, end)}\nreturn app;`)(serverRequire);
}

let app;
let server;
before(async () => {
    app = serverApp();
    server = await listen(app);
});
after(() => server.close());

// node:http sends the path exactly as given.
function send(method, target, { user, body } = {}) {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
        const req = http.request({
            host: '127.0.0.1', port: server.port, method, path: target, agent: false, timeout: 10_000,
            headers: {
                ...(user && { 'X-Test-User': user }),
                ...(payload && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }),
            },
        }, (res) => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => { text += chunk; });
            res.on('end', () => {
                let parsed = text;
                try { parsed = JSON.parse(text); } catch { /* not JSON */ }
                // The limiters act on 'finish'; let that run before the next request.
                setImmediate(() => resolve({ status: res.statusCode, body: parsed, remaining: res.headers['ratelimit-remaining'] }));
            });
        });
        req.on('timeout', () => req.destroy(new Error('no answer within 10 s')));
        req.on('error', reject);
        req.end(payload);
    });
}

// ---- a path with an empty segment ---------------------------------------------------------------
const LIMITED = [
    { target: '/api/compute-similarity', max: 60, ok: 200, counter: 'similarity', body: { text1: 'a', text2: 'b' } },
    { target: '/api/comments/7', max: 30, ok: 201, counter: 'moderation', body: { body: 'a comment' } },
    { target: '/api/feedback', max: 10, ok: 200, counter: 'feedback', body: { message: 'a message' } },
    { target: '/api/admin/check-validity/7', max: 10, ok: 200, counter: 'validity', body: {} },
];

// The path with each of its slashes doubled in turn, one tripled, and one added at the end.
function withEmptySegment(target) {
    const slashes = [...target.matchAll(/\//g)].map((m) => m.index);
    return [
        ...slashes.map((at) => `${target.slice(0, at)}/${target.slice(at)}`),
        `${target.slice(0, slashes[1])}//${target.slice(slashes[1])}`,
        `${target}//`,
    ];
}

for (const { target, max, ok, counter, body } of LIMITED) {
    test(`POST ${target}: a path with an empty segment is answered 404 before the route's middleware runs`, async () => {
        const user = `user-${counter}`;
        const start = ran[counter];
        for (let i = 0; i < max; i++) {
            assert.equal((await send('POST', target, { user, body })).status, ok, `request ${i + 1}`);
        }
        assert.equal(ran[counter] - start, max, 'the route answered each request');
        assert.equal((await send('POST', target, { user, body })).status, 429);

        const answers = [];
        for (const variant of withEmptySegment(target)) {
            answers.push([variant, await send('POST', variant, { user, body })]);
        }
        assert.equal(ran[counter] - start, max, 'the route did no further work');
        for (const [variant, res] of answers) {
            assert.equal(res.status, 404, variant);
            assert.deepEqual(res.body, NOT_FOUND, variant);
            assert.equal(res.remaining, undefined, `${variant}: no rate-limit header`);
        }
    });
}

test('a path with an empty segment is answered 404 on every kind of route, with or without a user', async () => {
    for (const target of ['//', '//health', '/health//', '//ready', '/api//daily-question', '/api//me',
        '/api/stripe//webhook', '/api/stripe/webhook//', '/api/questions/chatgpt//generate/1', '/no//such/path', '/api//me?x=1']) {
        for (const user of [undefined, 'user-any']) {
            const res = await send('GET', target, { user });
            assert.equal(res.status, 404, target);
            assert.deepEqual(res.body, NOT_FOUND, target);
        }
    }
});

test('server.js registers it before anything else', () => {
    // Express adds these two to every app itself.
    const layers = app._router.stack.filter((layer) => !['query', 'expressInit'].includes(layer.name));
    assert.equal(layers[0].name, 'refuseEmptyPathSegment');
});

// ---- everything else answers as before ------------------------------------------------------------
test('GET /health, /ready, / and the daily question answer without a user', async () => {
    const health = await send('GET', '/health');
    assert.equal(health.status, 200);
    assert.equal(health.body.status, 'healthy');
    const ready = await send('GET', '/ready');
    assert.equal(ready.status, 200);
    assert.equal(ready.body.applied.length, MIGRATIONS.length);
    assert.deepEqual(await send('GET', '/').then((r) => [r.status, r.body]), [200, 'Hello from the backend!']);
    const daily = await send('GET', '/api/daily-question');
    assert.equal(daily.status, 200);
    assert.equal(daily.body.question_text, DAILY.question_text);
});

test('a signed Stripe event is verified and accepted', () => withStripeEnv(async () => {
    const res = await deliver(server.port, makeEvent('evt_test_paths', 'customer.created', { id: 'cus_test_1', object: 'customer' }));
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { received: true });
}));

test('a request with no user is still answered 401, and an unknown path is still Express\'s own 404', async () => {
    assert.equal((await send('POST', '/api/feedback', { body: { message: 'm' } })).status, 401);
    const unknown = await send('GET', '/no/such/path');
    assert.equal(unknown.status, 404);
    assert.match(unknown.body, /Cannot GET/);
});

test('one trailing slash reaches the route and its limiter, as without it', async () => {
    assert.equal((await send('GET', '/health/')).status, 200);
    assert.equal((await send('GET', '/api/daily-question/')).status, 200);
    const user = 'user-trailing';
    const body = { message: 'a message' };
    const plain = await send('POST', '/api/feedback', { user, body });
    const trailing = await send('POST', '/api/feedback/', { user, body });
    assert.deepEqual([plain.status, plain.remaining], [200, '9']);
    assert.deepEqual([trailing.status, trailing.remaining], [200, '8']);
});

test('two slashes in the query string, or in the scheme of an absolute request target, are not part of the path', async () => {
    assert.equal((await send('GET', '/health?next=//a//b')).status, 200);
    assert.equal((await send('GET', '/api/daily-question?next=https://example.com//')).status, 200);
    assert.equal((await send('GET', 'http://127.0.0.1/health')).status, 200);
});

// Express matches routes on the path as sent and decodes only the parameters, so an encoded
// slash is a character inside one segment.
test('an encoded slash is left to Express', async () => {
    for (const target of ['/%2Fhealth', '/api%2F%2Fdaily-question', '/api/%2Fdaily-question']) {
        const res = await send('GET', target, { user: 'user-encoded' });
        assert.equal(res.status, 404, target);
        assert.match(res.body, /Cannot GET/, `${target}: no route matches`);
    }
    const comment = await send('POST', '/api/comments/7%2F%2F8', { user: 'user-encoded', body: { body: 'a comment' } });
    assert.deepEqual([comment.status, comment.remaining], [201, '29'], 'a parameter with encoded slashes reaches the route and its limiter');
});
