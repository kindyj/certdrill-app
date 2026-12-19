const { ipKeyGenerator } = require('express-rate-limit');
const { chargeUnlessFailed } = require('./chargeUnlessFailed');

// POST /api/feedback is mounted behind `auth` (server.js), so req.auth is always
// populated here. Key on the user, not the IP, so users who share an IP do not
// share a budget.
// The ipKeyGenerator(req.ip) fallback only fires for a token carrying neither
// claim. Keep that literal call: express-rate-limit v8's ERR_ERL_KEY_GEN_IPV6
// validator does a *source-text* match for `ipKeyGenerator` on any keyGenerator
// whose source mentions req.ip.
//
// `oid || sub`, never oid alone — middleware/resolveUser.js:2-4: B2C emits `oid`
// only when configured as an application claim; `sub` is always present. Keying
// on oid alone would collapse every user into one `u:undefined` bucket if the
// tenant stopped emitting it, and they would rate-limit each other.
const feedbackKeyGenerator = (req) => {
  const uid = req.auth?.oid || req.auth?.sub;
  return uid ? `u:${uid}` : ipKeyGenerator(req.ip);
};

const WINDOW_MS = 15 * 60 * 1000;
const MAX_PER_WINDOW = 10;

// This limiter lives in middleware/ (beside auth, adminOnly, checkQuota, aiLogger)
// rather than inline in server.js for one reason: server.js calls app.listen() on
// require, so it can never be imported by a test. That is exactly how issue #66
// shipped — express-rate-limit's validators NEVER throw, they console.error and
// the app keeps serving, so a broken limiter passes lint, boots clean, and
// silently limits nothing. Only a 429 assertion catches that.
//
// Built with chargeUnlessFailed: a submission answered with 400 or more does not spend
// the budget. A user who trips a 400, or who retries through a 500, must never be
// locked out by the server's own fault — they could otherwise burn their budget
// failing to report the very outage they are reporting. The guards in
// routes/feedback.js run before resolveUser and before any pool.query, so a rejected
// request costs no DB work and no AI spend. Every other admitted submission counts,
// including one whose response never finishes.
const feedbackLimiter = chargeUnlessFailed({
  windowMs: WINDOW_MS,
  max: MAX_PER_WINDOW,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: feedbackKeyGenerator,
  // Retry-After IS set, but it is not a CORS-safelisted response header, so the
  // browser cannot read it cross-origin (SWA -> App Service) without adding
  // exposedHeaders to cors(). Compose the real wait into the same { error } body
  // FeedbackButton already renders instead.
  message: (req) => {
    const reset = req.rateLimit?.resetTime;
    const mins = reset
      ? Math.max(1, Math.ceil((reset.getTime() - Date.now()) / 60000))
      : Math.ceil(WINDOW_MS / 60000);
    return {
      error: `You've sent a lot of feedback in a short time. Please try again in about ${mins} minute${mins === 1 ? '' : 's'}.`,
    };
  },
});

module.exports = { feedbackLimiter, feedbackKeyGenerator, WINDOW_MS, MAX_PER_WINDOW };
