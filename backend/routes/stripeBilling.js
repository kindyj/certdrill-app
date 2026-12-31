const express = require('express');
const resolveUser = require('../middleware/resolveUser');
const { checkoutLimiter, portalLimiter } = require('../middleware/stripeLimiters');
const { stripeClient, describeStripeError } = require('../functions/stripeClient');
const { isSubscribed, stripeCustomerOf } = require('../functions/stripeSubscriptions');
const {
    isPlan,
    priceFor,
    frontendOrigin,
    checkoutSessionParams,
    checkoutIdempotencyKey,
    portalSessionParams,
} = require('../functions/stripeCheckout');

// POST /api/stripe/checkout { plan: 'monthly' | 'annual' } — a hosted Checkout page to subscribe on.
// POST /api/stripe/portal — the hosted customer portal, to manage or cancel a subscription.
//
// Both answer 200 { url }, and the browser navigates there. A created session is not a
// subscription: only the webhook (routes/stripeWebhook.js) records one.
//
// Other answers, as { error }:
//   400  invalid_plan           the plan is not one of the two
//   404  no_subscription        (portal) no subscription is stored for the user
//   409  already_subscribed     (checkout) the user holds the plan already
//   502  stripe_error           Stripe refused the request or did not answer
//   503  payments_unavailable   a setting is missing: STRIPE_SECRET_KEY, FRONTEND_URL or,
//                               for checkout, the chosen plan's price
//
// The user comes from the token, and the customer from that user's stored subscriptions,
// never from the request. Neither the request body nor a Stripe error's message is logged.
// Each route carries its own per-user limiter (middleware/stripeLimiters.js).

module.exports = (pool) => {
    const router = express.Router();

    const unavailable = (res) => res.status(503).json({ error: 'payments_unavailable' });

    // Answers with the URL of the session `create` makes at Stripe.
    async function answerWithSession(res, label, create) {
        let session;
        try {
            session = await create();
        } catch (err) {
            console.error(`[stripe-${label}] session not created: ${describeStripeError(err)}`);
            return res.status(502).json({ error: 'stripe_error' });
        }
        return res.json({ url: session.url });
    }

    router.post('/checkout', checkoutLimiter, async (req, res) => {
        const plan = req.body?.plan;
        if (!isPlan(plan)) return res.status(400).json({ error: 'invalid_plan' });

        const stripe = stripeClient();
        const price = priceFor(plan);
        const origin = frontendOrigin();
        if (!stripe || !price || !origin) return unavailable(res);

        const userId = await resolveUser(req, pool);
        if (await isSubscribed(pool, userId)) return res.status(409).json({ error: 'already_subscribed' });

        const params = checkoutSessionParams({ userId, price, origin });
        const idempotencyKey = checkoutIdempotencyKey(params);
        return answerWithSession(res, 'checkout', () => stripe.checkout.sessions.create(params, { idempotencyKey }));
    });

    router.post('/portal', portalLimiter, async (req, res) => {
        const stripe = stripeClient();
        const origin = frontendOrigin();
        if (!stripe || !origin) return unavailable(res);

        const customer = await stripeCustomerOf(pool, await resolveUser(req, pool));
        if (!customer) return res.status(404).json({ error: 'no_subscription' });

        return answerWithSession(res, 'portal', () => stripe.billingPortal.sessions.create(portalSessionParams({ customer, origin })));
    });

    return router;
};
