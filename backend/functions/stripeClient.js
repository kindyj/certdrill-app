// stripeClient.js — the Stripe API client and webhook settings, read from the environment.
//
// Both settings are read on every call, never at require time, so adding or rotating a key
// is an app setting change with no deploy, and loading this module needs no key at all.
// With STRIPE_SECRET_KEY unset stripeClient() returns null, and the webhook answers 503.
//
// Neither value is ever logged, returned, or put in an error message. That includes the
// messages Stripe's own errors carry: a failed signature check can quote the end of the
// webhook secret, and an authentication error the end of the API key. Log a Stripe error
// with describeStripeError(), never with its message.

const Stripe = require('stripe');

const SECRET_KEY_ENV = 'STRIPE_SECRET_KEY';
const WEBHOOK_SECRET_ENV = 'STRIPE_WEBHOOK_SECRET';

// The API version every request uses, and so the shape of every object this code reads.
// It is the version the installed SDK was built for; stripeClient.test.js fails when an SDK
// upgrade changes that, so the upgrade also checks the fields read in stripeSubscriptions.js
// against the Stripe changelog (the billing period moved onto subscription items in
// 2025-03-31.basil, for example).
const STRIPE_API_VERSION = '2026-12-16.endive';

// How long one request to Stripe may take, and how many times a failed one is retried.
// The webhook makes its request inside a database transaction, so the request is short and
// not retried; Stripe delivers a failed event again later.
//
// The SDK's fetch HTTP client applies the timeout to the whole request, connecting and
// reading the answer included, and aborts the request when it runs out. The SDK's default
// Node client applies it only to inactivity on a connected socket, which is no bound on the
// whole request. applyStripeEvent (stripeSubscriptions.js) also stops waiting after
// STRIPE_FETCH_DEADLINE_MS whatever the client does; this makes the abandoned request end too.
const REQUEST_TIMEOUT_MS = 5_000;
const MAX_NETWORK_RETRIES = 0;

/** The options every client is built with. */
function stripeClientOptions() {
    return {
        apiVersion: STRIPE_API_VERSION,
        httpClient: Stripe.createFetchHttpClient(),
        timeout: REQUEST_TIMEOUT_MS,
        maxNetworkRetries: MAX_NETWORK_RETRIES,
    };
}

/** @returns {Stripe|null} a client for the configured account, or null when no key is set. */
function stripeClient(env = process.env) {
    const key = env[SECRET_KEY_ENV];
    if (!key) return null;
    return new Stripe(key, stripeClientOptions());
}

/** @returns {string|null} the webhook signing secret, or null when it is not set. */
function webhookSecret(env = process.env) {
    return env[WEBHOOK_SECRET_ENV] || null;
}

/**
 * Verifies a webhook request with the SDK's helper and returns its event.
 * @param {Buffer} rawBody - the request body exactly as received; a parsed body never verifies
 * @throws when the signature does not match the body and secret, or is too old
 */
function constructWebhookEvent(rawBody, signature, secret) {
    return Stripe.webhooks.constructEvent(rawBody, signature, secret);
}

/**
 * The parts of an error that are safe to log. A Stripe error is described by its type,
 * code, HTTP status and request id, never its message; any other error by its message.
 */
function describeStripeError(err) {
    if (typeof err?.type === 'string' && err.type.startsWith('Stripe')) {
        return [err.type, err.code, err.statusCode, err.requestId].filter(Boolean).join(' ');
    }
    return err?.message || String(err);
}

module.exports = {
    SECRET_KEY_ENV,
    WEBHOOK_SECRET_ENV,
    STRIPE_API_VERSION,
    stripeClientOptions,
    stripeClient,
    webhookSecret,
    constructWebhookEvent,
    describeStripeError,
};
