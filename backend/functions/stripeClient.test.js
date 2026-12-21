const { test } = require('node:test');
const assert = require('node:assert/strict');
const Stripe = require('stripe');

// Loading the module must not need any Stripe setting: server.js requires it at start-up
// whether or not payments are configured.
const {
    SECRET_KEY_ENV,
    WEBHOOK_SECRET_ENV,
    STRIPE_API_VERSION,
    stripeClient,
    webhookSecret,
    constructWebhookEvent,
    describeStripeError,
} = require('./stripeClient');

const PLACEHOLDER_KEY = 'fake-key';
const PLACEHOLDER_SECRET = 'fake-secret';

test('with no Stripe settings there is no client and no webhook secret', () => {
    assert.equal(stripeClient({}), null);
    assert.equal(webhookSecret({}), null);
    assert.equal(stripeClient({ [SECRET_KEY_ENV]: '' }), null);
    assert.equal(webhookSecret({ [WEBHOOK_SECRET_ENV]: '' }), null);
});

test('the settings are read on every call, not when the module loads', () => {
    const before = { key: process.env[SECRET_KEY_ENV], secret: process.env[WEBHOOK_SECRET_ENV] };
    try {
        delete process.env[SECRET_KEY_ENV];
        delete process.env[WEBHOOK_SECRET_ENV];
        assert.equal(stripeClient(), null);
        process.env[SECRET_KEY_ENV] = PLACEHOLDER_KEY;
        process.env[WEBHOOK_SECRET_ENV] = PLACEHOLDER_SECRET;
        assert.equal(typeof stripeClient()?.subscriptions?.retrieve, 'function');
        assert.equal(webhookSecret(), PLACEHOLDER_SECRET);
    } finally {
        for (const [name, value] of [[SECRET_KEY_ENV, before.key], [WEBHOOK_SECRET_ENV, before.secret]]) {
            if (value === undefined) delete process.env[name]; else process.env[name] = value;
        }
    }
});

test('the client uses the API version the installed SDK was built for', () => {
    // When an SDK upgrade changes its version this fails, and the fields read in
    // stripeSubscriptions.js are checked against the changelog before the pin moves.
    assert.equal(new Stripe(PLACEHOLDER_KEY).getApiField('version'), STRIPE_API_VERSION);
    const client = stripeClient({ [SECRET_KEY_ENV]: PLACEHOLDER_KEY });
    assert.equal(client.getApiField('version'), STRIPE_API_VERSION);
});

test('a request to Stripe gives up after 5 seconds and is not retried', () => {
    // The webhook's request is made while it holds a pool client and a lock, so this is
    // the longest it holds them for the fetch.
    const client = stripeClient({ [SECRET_KEY_ENV]: PLACEHOLDER_KEY });
    assert.equal(client.getApiField('timeout'), 5_000);
    assert.equal(client.getMaxNetworkRetries(), 0);
});

test('the webhook helper accepts the raw body and refuses a parsed one', () => {
    const payload = JSON.stringify({ id: 'evt_test_raw', object: 'event', type: 'customer.created', data: { object: {} } });
    const header = Stripe.webhooks.generateTestHeaderString({ payload, secret: PLACEHOLDER_SECRET });
    assert.equal(constructWebhookEvent(Buffer.from(payload), header, PLACEHOLDER_SECRET).id, 'evt_test_raw');
    assert.throws(() => constructWebhookEvent(JSON.parse(payload), header, PLACEHOLDER_SECRET), { type: 'StripeSignatureVerificationError' });
    assert.throws(() => constructWebhookEvent(Buffer.from(payload), header, 'another-secret'), { type: 'StripeSignatureVerificationError' });
});

test('a Stripe error is described without its message', () => {
    const err = new Stripe.errors.StripeAuthenticationError({
        message: 'Invalid API Key provided: test****MASK',
        code: 'api_key_invalid',
        statusCode: 401,
        requestId: 'req_test_1',
    });
    const described = describeStripeError(err);
    assert.equal(described, 'StripeAuthenticationError api_key_invalid 401 req_test_1');
    assert.doesNotMatch(described, /MASK/);
});

test('any other error is described by its message', () => {
    assert.equal(describeStripeError(new Error('connection terminated')), 'connection terminated');
});
