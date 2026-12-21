const { test } = require('node:test');
const assert = require('node:assert/strict');

// The Stripe webhook's own pool. That events cannot take the app's connections, against a
// real PostgreSQL, is in ../routes/stripeWebhook.db.test.js.

const { STRIPE_WEBHOOK_POOL_MAX, createStripeWebhookPool } = require('./stripeWebhookPool');
const { captureConsole } = require('../routes/stripeWebhook.testutil');

const SETTINGS = Object.freeze({
    host: 'db.invalid',
    database: 'certdrill',
    max: 10,
    idleTimeoutMillis: 600000,
    connectionTimeoutMillis: 5000,
    keepAlive: true,
});

test('the webhook\'s pool has two connections and otherwise the settings it is given', async () => {
    const pool = createStripeWebhookPool(SETTINGS);
    try {
        assert.equal(STRIPE_WEBHOOK_POOL_MAX, 2);
        assert.equal(pool.options.max, 2);
        for (const name of ['host', 'database', 'idleTimeoutMillis', 'connectionTimeoutMillis', 'keepAlive']) {
            assert.equal(pool.options[name], SETTINGS[name], name);
        }
        assert.equal(SETTINGS.max, 10, 'the settings passed in are not changed');
        assert.equal(pool.totalCount, 0, 'building the pool opens no connection');
    } finally {
        await pool.end();
    }
});

test('a failure on an idle connection is logged and does not end the process', async () => {
    const pool = createStripeWebhookPool(SETTINGS);
    try {
        // An EventEmitter with no 'error' listener throws this; a handled one does not.
        const lines = await captureConsole(() => {
            assert.doesNotThrow(() => pool.emit('error', new Error('Connection terminated unexpectedly')));
        });
        assert.deepEqual(lines, ['[stripe-webhook] an idle database connection failed: Connection terminated unexpectedly']);
    } finally {
        await pool.end();
    }
});
