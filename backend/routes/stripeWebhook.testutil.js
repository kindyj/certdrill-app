// Helpers for the Stripe route tests: a stand-in Stripe SDK, signed deliveries, and a
// server on a free port.
//
// installFakeStripe() must run before anything requires functions/stripeClient.js (and so
// before the webhook router), because that module binds the SDK when it is first loaded.
// The stand-in keeps the real SDK's webhook helpers, so signatures are checked by Stripe's
// own code, answers subscriptions.retrieve from a map the test controls, and records each
// checkout or portal session it is asked to create. Nothing here talks to Stripe.

const http = require('node:http');
const util = require('node:util');
const RealStripe = require('stripe');

// The settings functions/stripeClient.js reads. Spelled out rather than imported, because
// importing that module here would bind the real SDK before installFakeStripe() runs.
const SECRET_KEY_ENV = 'STRIPE_SECRET_KEY';
const WEBHOOK_SECRET_ENV = 'STRIPE_WEBHOOK_SECRET';

// Placeholders: the SDK checks neither value, and the fake client never sends a request.
const TEST_SECRET_KEY = 'fake-key';
const TEST_WEBHOOK_SECRET = 'fake-secret';

function installFakeStripe() {
    const fake = {
        constructed: [],
        subscriptions: new Map(),
        retrieved: [],
        // Replace to make a fetch fail or wait.
        retrieve: async (id) => {
            if (!fake.subscriptions.has(id)) throw new Error(`no such subscription in the test: ${id}`);
            return structuredClone(fake.subscriptions.get(id));
        },
        // Each session requested, as { kind: 'checkout' | 'portal', params, options }.
        sessions: [],
        // Replace to make creating a session fail.
        createSession: async (kind) => ({ id: `${kind}_test`, url: `https://stripe.test/${kind}` }),
    };
    const sessionsOf = (kind) => ({
        create: (params, options) => {
            fake.sessions.push(structuredClone({ kind, params, options }));
            return fake.createSession(kind);
        },
    });
    class FakeStripe {
        constructor(key, config) {
            fake.constructed.push({ key, config });
            this.subscriptions = {
                retrieve: (id) => {
                    fake.retrieved.push(id);
                    return fake.retrieve(id);
                },
            };
            this.checkout = { sessions: sessionsOf('checkout') };
            this.billingPortal = { sessions: sessionsOf('portal') };
        }
    }
    FakeStripe.webhooks = RealStripe.webhooks;
    FakeStripe.errors = RealStripe.errors;
    FakeStripe.createFetchHttpClient = RealStripe.createFetchHttpClient;
    const path = require.resolve('stripe');
    require.cache[path] = { id: path, filename: path, loaded: true, exports: FakeStripe };
    return fake;
}

/** Runs fn with the Stripe settings set (or, for a key given as undefined, unset). */
async function withStripeEnv(fn, settings = {}) {
    const values = {
        [SECRET_KEY_ENV]: TEST_SECRET_KEY,
        [WEBHOOK_SECRET_ENV]: TEST_WEBHOOK_SECRET,
        ...settings,
    };
    const before = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
    for (const [key, value] of Object.entries(values)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    try {
        return await fn();
    } finally {
        for (const [key, value] of Object.entries(before)) {
            if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
    }
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

/** A Stripe event envelope around `object`. */
function makeEvent(id, type, object, created = nowSeconds()) {
    return { id, object: 'event', created, type, livemode: false, data: { object } };
}

/** A subscription as subscriptions.retrieve returns it, with the fields the webhook reads. */
function makeSubscription(id, { userId, status = 'active', customer = 'cus_test_1', price = 'price_test_monthly',
    periodEnd = nowSeconds() + 30 * 86400, periodEnds = [periodEnd], cancelAtPeriodEnd = false, cancelAt = null } = {}) {
    return {
        id,
        object: 'subscription',
        customer,
        status,
        cancel_at_period_end: cancelAtPeriodEnd,
        cancel_at: cancelAt,
        metadata: userId === undefined ? {} : { user_id: String(userId) },
        items: {
            object: 'list',
            data: periodEnds.map((end, index) => ({
                id: `si_${id}_${index}`, object: 'subscription_item', price: { id: price }, current_period_end: end,
            })),
        },
    };
}

/** Starts `app` on a free local port. */
async function listen(app) {
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    return { port: server.address().port, close: () => new Promise((resolve) => server.close(resolve)) };
}

/** A Stripe-Signature header for `payload`, made by the SDK's own test helper. */
function sign(payload, { secret = TEST_WEBHOOK_SECRET, timestamp } = {}) {
    return RealStripe.webhooks.generateTestHeaderString({ payload, secret, ...(timestamp === undefined ? {} : { timestamp }) });
}

/**
 * POSTs `event` to the webhook, signed with `secret` (or with the header given; null sends
 * none), and returns { status, body }. node:http rather than fetch, which refuses some
 * local ports on this kind of machine.
 */
function deliver(port, event, { secret = TEST_WEBHOOK_SECRET, signature, path = '/api/stripe/webhook', body } = {}) {
    const payload = body ?? JSON.stringify(event);
    const header = signature === undefined ? sign(payload, { secret }) : signature;
    return new Promise((resolve, reject) => {
        const req = http.request({
            host: '127.0.0.1', port, path, method: 'POST',
            headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), ...(header === null ? {} : { 'stripe-signature': header }) },
        }, (res) => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => { text += chunk; });
            res.on('end', () => {
                let parsed = text;
                try { parsed = JSON.parse(text); } catch { /* not JSON */ }
                resolve({ status: res.statusCode, body: parsed });
            });
        });
        req.on('error', reject);
        req.end(payload);
    });
}

/** GETs `path` with an x-oid header, for routes mounted behind a stand-in auth. */
function get(port, path, oid) {
    return new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path, headers: { 'x-oid': oid } }, (res) => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => { text += chunk; });
            res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
        }).on('error', reject);
    });
}

/** Captures console output while fn runs, formatted as the console would print it. */
async function captureConsole(fn) {
    const lines = [];
    const saved = { log: console.log, warn: console.warn, error: console.error };
    for (const name of Object.keys(saved)) console[name] = (...args) => lines.push(util.format(...args));
    try {
        await fn();
    } finally {
        Object.assign(console, saved);
    }
    return lines;
}

module.exports = {
    TEST_SECRET_KEY,
    TEST_WEBHOOK_SECRET,
    installFakeStripe,
    withStripeEnv,
    nowSeconds,
    makeEvent,
    makeSubscription,
    listen,
    sign,
    deliver,
    get,
    captureConsole,
};
