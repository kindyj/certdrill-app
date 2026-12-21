const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

// POST /api/stripe/webhook up to the point where an event is applied: configuration,
// signature, and where server.js mounts it. Applying events against a real database is
// in stripeWebhook.db.test.js.

// The stand-in SDK goes in before the router is loaded (see stripeWebhook.testutil.js).
const {
    TEST_WEBHOOK_SECRET,
    installFakeStripe,
    withStripeEnv,
    makeEvent,
    listen,
    sign,
    deliver,
    captureConsole,
} = require('./stripeWebhook.testutil');
const fakeStripe = installFakeStripe();
const stripeWebhook = require('./stripeWebhook');

// A pool that fails the test if the route touches the database. `built` counts the calls to
// the factory the router is given.
const untouchedPool = () => {
    const pool = { used: 0, built: 0 };
    pool.query = async () => { pool.used += 1; throw new Error('the database must not be used'); };
    pool.connect = async () => { pool.used += 1; throw new Error('the database must not be used'); };
    pool.factory = () => { pool.built += 1; return pool; };
    return pool;
};

async function withWebhook(fn) {
    const pool = untouchedPool();
    const app = express();
    app.use('/api/stripe/webhook', stripeWebhook(pool.factory));
    const server = await listen(app);
    try {
        await fn(server.port, pool);
    } finally {
        await server.close();
    }
}

// An event type the webhook does not handle: verified, then answered without any work.
const unhandled = (id = 'evt_test_unhandled') => makeEvent(id, 'customer.created', { id: 'cus_test_1', object: 'customer' });
// A handled event, for checking nothing is read before the signature is.
const handled = () => makeEvent('evt_test_handled', 'customer.subscription.updated', { id: 'sub_test_1', object: 'subscription' });

test('with no Stripe settings the webhook answers 503 and reads nothing', () => withWebhook(async (port, pool) => {
    const clientsBefore = fakeStripe.constructed.length;
    await withStripeEnv(async () => {
        const res = await deliver(port, handled());
        assert.equal(res.status, 503);
        assert.deepEqual(res.body, { error: 'Payments are not configured.' });
    }, { STRIPE_SECRET_KEY: undefined, STRIPE_WEBHOOK_SECRET: undefined });
    assert.equal(pool.used, 0);
    assert.equal(pool.built, 0, 'no database pool is built');
    assert.equal(fakeStripe.constructed.length, clientsBefore, 'no Stripe client is built');
}));

test('with only one of the two Stripe settings the webhook still answers 503', () => withWebhook(async (port, pool) => {
    await withStripeEnv(async () => {
        assert.equal((await deliver(port, handled())).status, 503);
    }, { STRIPE_SECRET_KEY: undefined });
    await withStripeEnv(async () => {
        assert.equal((await deliver(port, handled())).status, 503);
    }, { STRIPE_WEBHOOK_SECRET: undefined });
    assert.equal(pool.used, 0);
    assert.equal(pool.built, 0);
}));

test('a correctly signed event is accepted', () => withWebhook(async (port) => {
    await withStripeEnv(async () => {
        const res = await deliver(port, unhandled());
        assert.equal(res.status, 200);
        assert.deepEqual(res.body, { received: true });
    });
    // The router built its client from the stand-in, so the stand-in was installed in time.
    assert.ok(fakeStripe.constructed.length > 0, 'the route must use the stand-in SDK');
}));

test('the client is built with the configured key on each request', () => withWebhook(async (port) => {
    fakeStripe.constructed.length = 0;
    await withStripeEnv(async () => {
        assert.equal((await deliver(port, unhandled('evt_test_key'))).status, 200);
    }, { STRIPE_SECRET_KEY: 'fake-key-two' });
    assert.equal(fakeStripe.constructed.at(-1).key, 'fake-key-two');
}));

test('an event signed with another secret is refused with 400 and reads nothing', () => withWebhook(async (port, pool) => {
    await withStripeEnv(async () => {
        const res = await deliver(port, handled(), { secret: 'wrong-secret' });
        assert.equal(res.status, 400);
        assert.deepEqual(res.body, { error: 'Invalid signature.' });
    });
    assert.equal(pool.used, 0);
    assert.equal(pool.built, 0, 'a refused request builds no database pool');
    assert.deepEqual(fakeStripe.retrieved, []);
}));

test('a body changed after signing is refused with 400', () => withWebhook(async (port, pool) => {
    await withStripeEnv(async () => {
        const event = handled();
        const signature = sign(JSON.stringify(event));
        const changed = JSON.stringify({ ...event, type: 'customer.subscription.deleted' });
        const res = await deliver(port, null, { body: changed, signature });
        assert.equal(res.status, 400);
    });
    assert.equal(pool.used, 0);
}));

test('a request with no signature, or a malformed one, is refused with 400', () => withWebhook(async (port, pool) => {
    await withStripeEnv(async () => {
        assert.equal((await deliver(port, handled(), { signature: null })).status, 400);
        assert.equal((await deliver(port, handled(), { signature: 'not-a-signature' })).status, 400);
        assert.equal((await deliver(port, handled(), { signature: 't=1,v1=00' })).status, 400);
    });
    assert.equal(pool.used, 0);
    assert.equal(pool.built, 0);
}));

test('the webhook builds its database pool once, on the first verified event', () => withWebhook(async (port, pool) => {
    await withStripeEnv(async () => {
        assert.equal((await deliver(port, unhandled('evt_test_pool_1'))).status, 200);
        assert.equal((await deliver(port, unhandled('evt_test_pool_2'))).status, 200);
    });
    assert.equal(pool.built, 1);
}));

test('an event signed too long ago is refused with 400', () => withWebhook(async (port) => {
    await withStripeEnv(async () => {
        const event = unhandled('evt_test_old');
        const payload = JSON.stringify(event);
        const signature = sign(payload, { timestamp: Math.floor(Date.now() / 1000) - 3600 });
        assert.equal((await deliver(port, null, { body: payload, signature })).status, 400);
    });
}));

test('a refused request logs a fixed line only', () => withWebhook(async (port) => {
    // Refusals of several kinds. Each must log the same fixed line and nothing else: nothing
    // from the request, the configured secret, or the SDK's error.
    const event = makeEvent('evt_test_secretive', 'customer.created', { id: 'cus_test_1', email: 'learner@example.com' });
    const payload = JSON.stringify(event);
    const refusals = {
        'signed with another secret': { signature: sign(payload, { secret: 'wrong-secret' }) },
        'body changed after signing': { body: JSON.stringify({ ...event, type: 'customer.deleted' }), signature: sign(payload) },
        'no signature': { signature: null },
        'signed too long ago': { signature: sign(payload, { timestamp: Math.floor(Date.now() / 1000) - 3600 }) },
        'signature with extra fields': { signature: `${sign(payload, { secret: 'wrong-secret' })},secret=whsec_${'*'.repeat(24)}zzzz,payload=00000000` },
    };
    for (const [kind, options] of Object.entries(refusals)) {
        let res;
        const lines = await captureConsole(() => withStripeEnv(async () => {
            res = await deliver(port, null, { body: payload, ...options });
        }));
        assert.equal(res.status, 400, kind);
        assert.deepEqual(lines, ['[stripe-webhook] rejected a request whose signature did not verify'], kind);
        const logged = lines.join('\n');
        for (const text of ['learner@example.com', 'evt_test_secretive', TEST_WEBHOOK_SECRET, TEST_WEBHOOK_SECRET.slice(-4),
            String(TEST_WEBHOOK_SECRET.length), 'wrong-secret', 'whsec_', 'signing secret', 'Webhook']) {
            assert.ok(!logged.includes(text), `${kind}: the log must not contain ${JSON.stringify(text)}`);
        }
    }
}));

// ----------------------------------------------------------------------------------------
// Where server.js mounts the webhook. server.js starts listening when it is loaded, so the
// lines are read out of it and run here, in the order the file has them.

const SERVER = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8').replace(/\r\n/g, '\n');

function lineWith(needle) {
    const at = SERVER.indexOf(needle);
    assert.notEqual(at, -1, `server.js no longer contains ${needle}`);
    assert.equal(SERVER.indexOf(needle, at + 1), -1, `server.js contains ${needle} more than once`);
    return { at, text: SERVER.slice(SERVER.lastIndexOf('\n', at) + 1, SERVER.indexOf('\n', at)) };
}

const MOUNT = lineWith("app.use('/api/stripe/webhook',");
const JSON_BODIES = lineWith('app.use(express.json());');
const AUTH = lineWith("app.use('/api', auth);");

// Runs the given server.js lines, in the given order, against a fresh app whose auth
// refuses every request the way express-jwt does without a token.
async function withServerLines(lines, fn) {
    const app = express();
    const pool = untouchedPool();
    const poolSettings = { stands: 'for server.js\'s settings' };
    // The webhook's pool is built from server.js's own settings.
    const createStripeWebhookPool = (settings) => {
        assert.equal(settings, poolSettings);
        return pool.factory();
    };
    const auth = (_req, res) => res.status(401).json({ error: 'Unauthorized' });
    new Function('app', 'express', 'stripeWebhook', 'createStripeWebhookPool', 'poolSettings', 'auth', lines.map((l) => l.text).join('\n'))(
        app, express, stripeWebhook, createStripeWebhookPool, poolSettings, auth);
    const server = await listen(app);
    try {
        await fn(server.port, pool);
    } finally {
        await server.close();
    }
}

test('server.js mounts the webhook before it parses JSON bodies and before auth', () => {
    assert.ok(MOUNT.at < JSON_BODIES.at, 'the webhook must come before express.json()');
    assert.ok(MOUNT.at < AUTH.at, 'the webhook must come before the auth middleware');
});

const inFileOrder = (lines) => [...lines].sort((a, b) => a.at - b.at);

test('through server.js\'s own lines, in its order, a signed event is verified and accepted', () => withServerLines(inFileOrder([MOUNT, JSON_BODIES, AUTH]), async (port, pool) => {
    await withStripeEnv(async () => {
        const res = await deliver(port, unhandled('evt_test_wiring'));
        assert.equal(res.status, 200);
        assert.deepEqual(res.body, { received: true });
    });
    assert.equal(pool.built, 1, 'the webhook\'s own pool, built from server.js\'s settings');
}));

test('a body parsed as JSON before the webhook can never pass verification', () => withServerLines([JSON_BODIES, MOUNT, AUTH], async (port) => {
    // The same lines with the order swapped: the check above is what keeps this order out.
    await withStripeEnv(async () => {
        const res = await deliver(port, unhandled('evt_test_parsed'));
        assert.equal(res.status, 400);
    });
}));

test('auth mounted before the webhook would refuse Stripe\'s requests', () => withServerLines([AUTH, MOUNT, JSON_BODIES], async (port) => {
    await withStripeEnv(async () => {
        assert.equal((await deliver(port, unhandled('evt_test_auth'))).status, 401);
    });
}));
