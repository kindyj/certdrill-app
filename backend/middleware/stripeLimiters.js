const { rateLimit } = require('express-rate-limit');
const { keyGenerator } = require('./aiLimiters');

// The limiters for POST /api/stripe/checkout and POST /api/stripe/portal, keyed per user.
// routes/stripeBilling.js applies each one on its route.
//
// Plain rateLimit(), not chargeUnlessFailed: each route calls Stripe before it answers, so
// an answer of 400 or more can come after the call. Every admitted request counts,
// whatever its answer, which makes the limit a bound on the calls to Stripe.
//
// One bucket each, so a user who has used up the checkout can still open the portal, where
// a subscription is cancelled.

const WINDOW_MS = 15 * 60 * 1000;
const MAX_PER_WINDOW = 10;

const options = {
  windowMs: WINDOW_MS,
  max: MAX_PER_WINDOW,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator,
  skipFailedRequests: false,
  // The wait is in the body because the browser cannot read Retry-After across origins.
  message: (req) => {
    const mins = Math.max(1, Math.ceil((req.rateLimit.resetTime.getTime() - Date.now()) / 60000));
    return { error: `Too many requests. Please try again in about ${mins} minute${mins === 1 ? '' : 's'}.` };
  },
};

const checkoutLimiter = rateLimit(options);
const portalLimiter = rateLimit(options);

module.exports = { checkoutLimiter, portalLimiter, MAX_PER_WINDOW, WINDOW_MS };
