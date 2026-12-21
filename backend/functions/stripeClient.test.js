const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const Stripe = require('stripe');

// Loading the module must not need any Stripe setting: server.js requires it at start-up
// whether or not payments are configured.
const {
    SECRET_KEY_ENV,
    WEBHOOK_SECRET_ENV,
    STRIPE_API_VERSION,
    stripeClientOptions,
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

test('the client uses the SDK\'s fetch HTTP client with a 5 second timeout and no retries', () => {
    const client = stripeClient({ [SECRET_KEY_ENV]: PLACEHOLDER_KEY });
    assert.equal(client.getApiField('httpClient').getClientName(), 'fetch');
    assert.equal(client.getApiField('timeout'), 5_000);
    assert.equal(client.getMaxNetworkRetries(), 0);
});

// Ports that fetch() refuses to connect to. An OS whose ephemeral range starts low can hand
// one of them out for listen(0), so the server is moved off them.
const FETCH_BLOCKED_PORTS = new Set([1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566,
    6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080]);

/** A local server for `handler`, on a port fetch() will use. Records each connection's close. */
async function localServer(handler) {
    for (;;) {
        const server = http.createServer(handler);
        const closes = [];
        server.on('connection', (socket) => socket.on('close', () => closes.push(Date.now())));
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        const { port } = server.address();
        if (!FETCH_BLOCKED_PORTS.has(port)) {
            return { port, closes, close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }) };
        }
        await new Promise((resolve) => server.close(resolve));
    }
}

test('a request still unanswered, or still arriving, after 5 seconds is abandoned and its connection closed', async () => {
    let requests = 0;
    const servers = {
        'never answers': await localServer(() => { requests += 1; }),
        // Headers at once, then the body one byte a second: each byte resets an inactivity timer.
        'answers one byte a second': await localServer((_req, res) => {
            requests += 1;
            res.writeHead(200, { 'content-type': 'application/json' });
            const body = JSON.stringify({ id: 'sub_test_slow', object: 'subscription', status: 'active' });
            let sent = 0;
            const timer = setInterval(() => (sent < body.length ? res.write(body[sent++]) : res.end()), 1000);
            res.on('close', () => clearInterval(timer));
        }),
    };
    try {
        await Promise.all(Object.entries(servers).map(async ([kind, server]) => {
            const client = new Stripe(PLACEHOLDER_KEY, {
                ...stripeClientOptions(),
                host: '127.0.0.1', port: server.port, protocol: 'http',
            });
            const start = Date.now();
            await assert.rejects(client.subscriptions.retrieve('sub_test_slow'), { type: 'StripeConnectionError' }, kind);
            const elapsed = Date.now() - start;
            assert.ok(elapsed >= 4_900 && elapsed < 6_500, `${kind}: gave up after ${elapsed} ms`);
            await new Promise((resolve) => setTimeout(resolve, 200));
            assert.equal(server.closes.length, 1, `${kind}: the connection is closed`);
            assert.ok(server.closes[0] - start < 6_500, `${kind}: closed after ${server.closes[0] - start} ms`);
        }));
        assert.equal(requests, 2, 'one request each: nothing is retried');
    } finally {
        await Promise.all(Object.values(servers).map((server) => server.close()));
    }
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
