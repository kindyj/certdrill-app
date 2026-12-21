const express = require('express');
const { stripeClient, webhookSecret, constructWebhookEvent, describeStripeError } = require('../functions/stripeClient');
const { applyStripeEvent } = require('../functions/stripeSubscriptions');

// POST /api/stripe/webhook — where Stripe delivers events.
//
// server.js mounts this router before express.json() and before the auth middleware. The
// signature covers the exact bytes Stripe sent, so the body must reach express.raw() below
// unparsed; and Stripe sends no user token. stripeWebhook.test.js runs server.js's own
// lines to hold that order.
//
// Answers:
//   503  Stripe is not configured (STRIPE_SECRET_KEY or STRIPE_WEBHOOK_SECRET is unset).
//        Nothing is read or verified.
//   400  the request is not an event signed with the webhook secret.
//   200  the event was applied, had already been applied, names no subscription, or names
//        one that cannot be matched to a user (logged; a retry could not change it).
//   500  the event was not applied: its user's record does not exist yet, the fetch from
//        Stripe failed or had no answer within 5 s, a lock wait timed out, no webhook
//        database connection came free in time, or a query failed. Nothing was written, and
//        Stripe delivers the event again.
//
// What an event does is in functions/stripeSubscriptions.js. Neither the request body nor
// the message of a Stripe error is ever logged (see functions/stripeClient.js).
//
// createPool builds the webhook's own database pool (functions/stripeWebhookPool.js). It is
// called once, on the first event that passes the signature check, so nothing is built or
// opened while Stripe is not configured or for a request that is refused.

module.exports = (createPool) => {
    const router = express.Router();
    let pool = null;

    router.post('/', express.raw({ type: 'application/json' }), async (req, res) => {
        const secret = webhookSecret();
        const stripe = stripeClient();
        if (!secret || !stripe) {
            return res.status(503).json({ error: 'Payments are not configured.' });
        }

        let event;
        try {
            event = constructWebhookEvent(req.body, req.get('stripe-signature'), secret);
        } catch (_err) {
            console.warn('[stripe-webhook] rejected a request whose signature did not verify');
            return res.status(400).json({ error: 'Invalid signature.' });
        }

        let outcome;
        try {
            pool ??= createPool();
            outcome = await applyStripeEvent(pool, stripe, event);
        } catch (err) {
            console.error(`[stripe-webhook] ${event.id} ${event.type}: failed, Stripe will retry: ${describeStripeError(err)}`);
            return res.status(500).json({ error: 'Event not processed.' });
        }

        if (outcome.result === 'unmatched') {
            console.error(`[stripe-webhook] ${event.id} ${event.type}: ${outcome.subscriptionId} not applied (${outcome.reason})`);
        } else if (outcome.result === 'applied') {
            console.log(`[stripe-webhook] ${event.id} ${event.type}: ${outcome.subscriptionId} for user ${outcome.userId} is ${outcome.status}`);
        }
        return res.json({ received: true });
    });

    return router;
};
