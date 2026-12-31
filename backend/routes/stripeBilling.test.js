const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const express = require('express');
const RealStripe = require('stripe');

// POST /api/stripe/checkout and POST /api/stripe/portal, mounted by server.js's own lines.
// The queries behind them run against PostgreSQL in stripeBilling.db.test.js; here a pool
// answers each query from a map of users.

// The stand-in SDK goes in before the router is loaded (see stripeWebhook.testutil.js).
const { TEST_SECRET_KEY, installFakeStripe, withStripeEnv, listen, captureConsole } = require('./stripeWebhook.testutil');
const fakeStripe = installFakeStripe();
const createSession = fakeStripe.createSession;
const { checkoutLimiter, portalLimiter, MAX_PER_WINDOW, WINDOW_MS } = require('../middleware/stripeLimiters');
const { CHECKOUT_ATTEMPT_MS } = require('../functions/stripeCheckout');

beforeEach(() => {
    fakeStripe.sessions.length = 0;
    fakeStripe.createSession = createSession;
});

const SETTINGS = {
    STRIPE_PRICE_MONTHLY: 'price_test_monthly',
    STRIPE_PRICE_ANNUAL: 'price_test_annual',
    FRONTEND_URL: 'https://app.example.test',
};

const SERVER = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8').replace(/\r\n/g, '\n').split('\n');
const lineStarting = (start) => {
    const found = SERVER.filter((line) => line.startsWith(start));
    assert.equal(found.length, 1, `server.js has one line starting ${start}`);
    return found[0];
};
// In the order server.js has them.
const LINES = [
    'app.use(express.json());',
    "app.use('/api', auth);",
    "app.use('/api/stripe', ",
].map(lineStarting).sort((a, b) => SERVER.indexOf(a) - SERVER.indexOf(b));

// `users` maps a token's oid to { id, subscribed, customer }.
function fakePool(users) {
    const byId = (id) => Object.values(users).find((user) => user.id === id);
    return {
        query: async (text, params) => {
            if (text.includes('INSERT INTO users')) return { rows: [{ id: users[params[0]].id }] };
            if (text.includes('AS subscribed')) return { rows: [{ subscribed: byId(params[0]).subscribed === true }] };
            if (text.includes('SELECT stripe_customer_id')) {
                const { customer } = byId(params[0]);
                return { rows: customer ? [{ stripe_customer_id: customer }] : [] };
            }
            throw new Error(`unexpected query: ${text}`);
        },
    };
}

// The limiters keep their counts between tests, so each test uses its own oid.
async function withApp(users, fn, settings = {}) {
    const app = express();
    const auth = (req, res, next) => {
        const oid = req.get('x-oid');
        if (!oid) return res.status(401).json({ error: 'Unauthorized' });
        req.auth = { oid };
        return next();
    };
    const requireFromServer = (name) => require(path.join(__dirname, '..', name));
    new Function('app', 'express', 'auth', 'require', 'pool', LINES.join('\n'))(app, express, auth, requireFromServer, fakePool(users));
    const server = await listen(app);
    // node:http rather than fetch, which refuses some local ports.
    const post = (route, oid, body = {}) => new Promise((resolve, reject) => {
        const req = http.request({
            host: '127.0.0.1', port: server.port, path: `/api/stripe/${route}`, method: 'POST',
            headers: { 'content-type': 'application/json', ...(oid && { 'x-oid': oid }) },
        }, (res) => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => { text += chunk; });
            res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
        });
        req.on('error', reject);
        req.end(JSON.stringify(body));
    });
    try {
        await withStripeEnv(() => fn(post), { ...SETTINGS, ...settings });
    } finally {
        await server.close();
    }
}

test('the checkout creates a hosted Managed Payments subscription session that names the user in both places', () => withApp({ 'co-basic': { id: 41 } }, async (post) => {
    const res = await post('checkout', 'co-basic', { plan: 'monthly' });
    assert.deepEqual(res, { status: 200, body: { url: 'https://stripe.test/checkout' } });
    assert.equal(fakeStripe.sessions.length, 1);
    assert.equal(fakeStripe.sessions[0].kind, 'checkout');
    // The whole request: Managed Payments refuses several other parameters.
    assert.deepEqual(fakeStripe.sessions[0].params, {
        mode: 'subscription',
        managed_payments: { enabled: true },
        line_items: [{ price: 'price_test_monthly', quantity: 1 }],
        allow_promotion_codes: true,
        client_reference_id: '41',
        subscription_data: { metadata: { user_id: '41' } },
        success_url: 'https://app.example.test/subscription/success',
        cancel_url: 'https://app.example.test/subscription/cancelled',
    });
}));

test('the price is chosen by the plan\'s key only, and nothing else in the body is used', () => withApp({ 'co-price': { id: 42 } }, async (post) => {
    const res = await post('checkout', 'co-price', {
        plan: 'annual', price: 'price_other', userId: 7, user_id: 7, client_reference_id: '7', success_url: 'https://other.example.test',
    });
    assert.equal(res.status, 200);
    const { params } = fakeStripe.sessions[0];
    assert.deepEqual(params.line_items, [{ price: 'price_test_annual', quantity: 1 }]);
    assert.equal(params.client_reference_id, '42');
    assert.equal(params.subscription_data.metadata.user_id, '42');
    assert.equal(params.success_url, 'https://app.example.test/subscription/success');
}));

test('any other plan is refused with 400', () => withApp({ 'co-plan': { id: 43 } }, async (post) => {
    for (const plan of [undefined, null, '', 'weekly', 'Monthly', 'price_test_monthly', 'constructor', ['monthly'], { plan: 'monthly' }]) {
        assert.deepEqual(await post('checkout', 'co-plan', { plan }), { status: 400, body: { error: 'invalid_plan' } }, JSON.stringify(plan));
    }
    assert.equal(fakeStripe.sessions.length, 0);
}));

test('a user who is already subscribed is refused with 409', () => withApp({ 'co-subscribed': { id: 44, subscribed: true } }, async (post) => {
    assert.deepEqual(await post('checkout', 'co-subscribed', { plan: 'monthly' }), { status: 409, body: { error: 'already_subscribed' } });
    assert.equal(fakeStripe.sessions.length, 0);
}));

test('a retry within one attempt repeats the idempotency key and parameters; another plan, user or attempt has its own key', (t) => withApp({ 'co-retry': { id: 45 }, 'co-retry-2': { id: 46 } }, async (post) => {
    const start = 1_000 * CHECKOUT_ATTEMPT_MS;
    t.mock.timers.enable({ apis: ['Date'], now: start });

    // The first answer is lost; the retry must not make a second session.
    fakeStripe.createSession = async () => { throw new RealStripe.errors.StripeConnectionError({ message: 'reset' }); };
    await captureConsole(async () => assert.equal((await post('checkout', 'co-retry', { plan: 'monthly' })).status, 502));
    fakeStripe.createSession = createSession;
    t.mock.timers.setTime(start + CHECKOUT_ATTEMPT_MS - 1);
    assert.equal((await post('checkout', 'co-retry', { plan: 'monthly' })).status, 200);

    const [first, retry] = fakeStripe.sessions;
    assert.match(first.options.idempotencyKey, /^checkout-[0-9a-f]{64}$/);
    assert.deepEqual(retry, first);

    await post('checkout', 'co-retry', { plan: 'annual' });
    await post('checkout', 'co-retry-2', { plan: 'monthly' });
    t.mock.timers.setTime(start + CHECKOUT_ATTEMPT_MS);
    await post('checkout', 'co-retry', { plan: 'monthly' });
    const keys = fakeStripe.sessions.map((session) => session.options.idempotencyKey);
    assert.equal(new Set(keys).size, 4, 'one key shared by the retry, and three others');
}));

test('the portal opens for the caller\'s own stored customer, whatever the body names', () => withApp({
    'po-caller': { id: 51, customer: 'cus_test_caller' }, 'po-other': { id: 52, customer: 'cus_test_other' },
}, async (post) => {
    const res = await post('portal', 'po-caller', { customer: 'cus_test_other', userId: 52 });
    assert.deepEqual(res, { status: 200, body: { url: 'https://stripe.test/portal' } });
    assert.deepEqual(fakeStripe.sessions.map(({ kind, params }) => ({ kind, params })), [
        { kind: 'portal', params: { customer: 'cus_test_caller', return_url: 'https://app.example.test/profile' } },
    ]);
}));

test('the portal answers 404 for a user with no stored customer', () => withApp({ 'po-none': { id: 53 } }, async (post) => {
    assert.deepEqual(await post('portal', 'po-none'), { status: 404, body: { error: 'no_subscription' } });
    assert.equal(fakeStripe.sessions.length, 0);
}));

test('a missing setting answers 503 and asks Stripe for nothing', async () => {
    const users = { 'un-1': { id: 61, customer: 'cus_test_61' } };
    const refused = { status: 503, body: { error: 'payments_unavailable' } };
    const accepted = 200;
    const cases = [
        // [settings, monthly, annual, portal]
        [{ STRIPE_SECRET_KEY: undefined }, refused, refused, refused],
        [{ FRONTEND_URL: undefined }, refused, refused, refused],
        [{ FRONTEND_URL: 'app.example.test' }, refused, refused, refused],
        [{ FRONTEND_URL: 'ftp://app.example.test' }, refused, refused, refused],
        [{ STRIPE_PRICE_MONTHLY: undefined }, refused, accepted, accepted],
        [{ STRIPE_PRICE_ANNUAL: '' }, accepted, refused, accepted],
    ];
    for (const [settings, ...expected] of cases) {
        await withApp(users, async (post) => {
            const answers = [await post('checkout', 'un-1', { plan: 'monthly' }), await post('checkout', 'un-1', { plan: 'annual' }), await post('portal', 'un-1')];
            answers.forEach((answer, index) => {
                const label = `${JSON.stringify(settings)} request ${index}`;
                if (expected[index] === accepted) assert.equal(answer.status, accepted, label);
                else assert.deepEqual(answer, refused, label);
            });
        }, settings);
        checkoutLimiter.resetKey('u:un-1');
        portalLimiter.resetKey('u:un-1');
    }
    assert.equal(fakeStripe.sessions.length, 4, 'only the accepted requests reached Stripe');
});

test('only the origin of FRONTEND_URL is used', () => withApp({ 'co-origin': { id: 62 } }, async (post) => {
    await post('checkout', 'co-origin', { plan: 'monthly' });
    assert.equal(fakeStripe.sessions[0].params.success_url, 'https://app.example.test/subscription/success');
}, { FRONTEND_URL: 'https://app.example.test/some/page/' }));

test('when Stripe refuses, the answer and the log carry nothing from its message, the request or the settings', () => withApp({ 'er-1': { id: 63, customer: 'cus_test_63' } }, async (post) => {
    fakeStripe.createSession = async () => {
        throw new RealStripe.errors.StripeAuthenticationError({
            message: `Invalid API Key provided: ${TEST_SECRET_KEY}`, code: 'api_key_invalid', statusCode: 401, requestId: 'req_test_1',
        });
    };
    const answers = [];
    const lines = await captureConsole(async () => {
        answers.push(await post('checkout', 'er-1', { plan: 'monthly', note: 'from-the-body' }));
        answers.push(await post('portal', 'er-1', { note: 'from-the-body' }));
    });
    for (const answer of answers) assert.deepEqual(answer, { status: 502, body: { error: 'stripe_error' } });
    assert.deepEqual(lines, [
        '[stripe-checkout] session not created: StripeAuthenticationError api_key_invalid 401 req_test_1',
        '[stripe-portal] session not created: StripeAuthenticationError api_key_invalid 401 req_test_1',
    ]);
}));

test('a successful request logs nothing', () => withApp({ 'lo-1': { id: 64, customer: 'cus_test_64' } }, async (post) => {
    const lines = await captureConsole(async () => {
        await post('checkout', 'lo-1', { plan: 'monthly' });
        await post('portal', 'lo-1');
    });
    assert.deepEqual(lines, []);
}));

test('both routes need a signed-in user', () => withApp({}, async (post) => {
    assert.equal((await post('checkout', null, { plan: 'monthly' })).status, 401);
    assert.equal((await post('portal', null)).status, 401);
    assert.equal(fakeStripe.sessions.length, 0);
}));

test('a checkout attempt lasts 5 minutes, and the limiters allow 10 requests in 15 minutes', () => {
    assert.equal(CHECKOUT_ATTEMPT_MS, 300_000);
    assert.equal(MAX_PER_WINDOW, 10);
    assert.equal(WINDOW_MS, 900_000);
});

// Against the real router on server.js's own mount line, so removing a limiter fails these.
for (const [route, body, other] of [['checkout', { plan: 'monthly' }, 'portal'], ['portal', {}, 'checkout']]) {
    test(`the ${route} route is limited per user, counting refused requests, and separately from ${other}`, () => {
        const oid = `li-${route}`;
        return withApp({ [oid]: { id: 71, customer: 'cus_test_71' }, [`${oid}-2`]: { id: 72, customer: 'cus_test_72' } }, async (post) => {
            fakeStripe.createSession = async () => { throw new RealStripe.errors.StripeConnectionError({ message: 'reset' }); };
            await captureConsole(async () => {
                for (let i = 0; i < MAX_PER_WINDOW; i += 1) assert.equal((await post(route, oid, body)).status, 502, `request ${i + 1}`);
            });
            fakeStripe.createSession = createSession;
            const limited = await post(route, oid, body);
            assert.equal(limited.status, 429);
            assert.match(limited.body.error, /try again in about 15 minutes\./);
            for (const form of [`/${route}`, `${route}/`, route.toUpperCase()]) {
                assert.equal((await post(form, oid, body)).status, 429, form);
            }
            assert.equal(fakeStripe.sessions.length, MAX_PER_WINDOW, 'a limited request does not reach Stripe');

            assert.equal((await post(route, `${oid}-2`, body)).status, 200, 'another user has a separate count');
            assert.equal((await post(other, oid, { plan: 'monthly' })).status, 200, 'the other route has a separate count');
        });
    });
}

test('the limiters are built with no express-rate-limit validation errors', async () => {
    const file = require.resolve('../middleware/stripeLimiters');
    const lines = await captureConsole(() => { delete require.cache[file]; require(file); });
    assert.deepEqual(lines, []);
});
