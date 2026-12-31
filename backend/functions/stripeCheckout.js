// stripeCheckout.js — what the checkout and customer portal routes (routes/stripeBilling.js)
// send to Stripe, and the settings they read.
//
// Every setting is read on every call, like the ones in stripeClient.js.

const { createHash } = require('node:crypto');
const { USER_REFERENCE_METADATA_KEY } = require('./stripeSubscriptions');

const FRONTEND_URL_ENV = 'FRONTEND_URL';

// The plans a request may name, and the setting that holds each one's Stripe price id.
const PLAN_PRICE_ENVS = new Map([
    ['monthly', 'STRIPE_PRICE_MONTHLY'],
    ['annual', 'STRIPE_PRICE_ANNUAL'],
]);

const isPlan = (plan) => PLAN_PRICE_ENVS.has(plan);

/** @returns {string|null} the plan's Stripe price id, or null when it is not set. */
function priceFor(plan, env = process.env) {
    return env[PLAN_PRICE_ENVS.get(plan)] || null;
}

/** @returns {string|null} the frontend's origin, or null when FRONTEND_URL is unset or not an http(s) URL. */
function frontendOrigin(env = process.env) {
    const value = env[FRONTEND_URL_ENV];
    if (!value || !URL.canParse(value)) return null;
    const { protocol, origin } = new URL(value);
    return protocol === 'https:' || protocol === 'http:' ? origin : null;
}

/**
 * The Checkout Session for one user and price: Stripe's hosted page, with Managed Payments
 * (Stripe is the merchant of record).
 *
 * The webhook matches the subscription to its user by the subscription's metadata, and
 * checks client_reference_id against it (stripeSubscriptions.js), so both name the user.
 *
 * Managed Payments refuses the parameters it controls itself, among them automatic_tax,
 * payment_method_types and invoice_creation. Before adding a parameter, check the list at
 * https://docs.stripe.com/payments/managed-payments/update-checkout
 */
function checkoutSessionParams({ userId, price, origin }) {
    const userReference = String(userId);
    return {
        mode: 'subscription',
        managed_payments: { enabled: true },
        line_items: [{ price, quantity: 1 }],
        allow_promotion_codes: true,
        client_reference_id: userReference,
        subscription_data: { metadata: { [USER_REFERENCE_METADATA_KEY]: userReference } },
        success_url: `${origin}/subscription/success`,
        cancel_url: `${origin}/subscription/cancelled`,
    };
}

// How long identical requests count as one checkout attempt. Stripe answers a repeated key
// with its first answer, a stored 500 or a finished session included, so this is short.
const CHECKOUT_ATTEMPT_MS = 5 * 60 * 1000;

/**
 * The idempotency key of a checkout attempt. Identical parameters within one clock window of
 * CHECKOUT_ATTEMPT_MS give the same key, so a repeated click or a retry after a lost answer
 * gets the session already created. The key covers every parameter, because Stripe refuses a
 * key that comes back with different ones.
 */
function checkoutIdempotencyKey(params, now = Date.now()) {
    const attempt = Math.floor(now / CHECKOUT_ATTEMPT_MS);
    return `checkout-${createHash('sha256').update(JSON.stringify([attempt, params])).digest('hex')}`;
}

/** The customer portal session for one Stripe customer. */
function portalSessionParams({ customer, origin }) {
    return { customer, return_url: `${origin}/profile` };
}

module.exports = {
    FRONTEND_URL_ENV,
    CHECKOUT_ATTEMPT_MS,
    isPlan,
    priceFor,
    frontendOrigin,
    checkoutSessionParams,
    checkoutIdempotencyKey,
    portalSessionParams,
};
