const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const { chargeUnlessFailed } = require('./chargeUnlessFailed');

// The AI rate limiters. These live in middleware/ (beside feedbackLimiter, auth,
// checkQuota, aiLogger) rather than inline in server.js for one reason: server.js
// calls app.listen() on require, so nothing defined in it can ever be imported by
// a test. express-rate-limit's validators never throw (they console.error and keep
// serving), so a misconfigured limiter can boot and limit nothing; only a 429
// assertion proves one works. See aiLimiters.test.js. (Issue #66.)

// Key on the authenticated user, not the IP. All /api/* routes sit behind
// `app.use('/api', auth)` (server.js), so req.auth is populated before the limiter
// runs; per-user keys also avoid penalising users who share one IP.
// `oid || sub`, never oid alone — middleware/resolveUser.js:2-4: B2C emits `oid`
// only when configured as an application claim; `sub` is always present. Keying on
// oid alone would collapse every user into one `u:undefined` bucket if the tenant
// stopped emitting it. Keep the literal `ipKeyGenerator(req.ip)` fallback in the
// source: express-rate-limit v8's ERR_ERL_KEY_GEN_IPV6 validator does a source-text
// match for `ipKeyGenerator` on any custom keyGenerator whose source mentions
// req.ip, and this keeps it quiet. Do NOT also pass an ipv6Subnet option alongside a
// custom keyGenerator — that trips ERR_ERL_IPV6SUBNET_OR_KEYGENERATOR.
const keyGenerator = (req) => {
  const uid = req.auth?.oid || req.auth?.sub;
  return uid ? `u:${uid}` : ipKeyGenerator(req.ip);
};

const WINDOW_MS = 15 * 60 * 1000;

// Compose the real wait time into the { error } body. FreeTextAnswerForm.js (and the
// other callers) render data.error verbatim, and Retry-After is not a CORS-safelisted
// header the SWA frontend can read cross-origin — so the wait has to live in the body.
const limitMessage = (req) => {
  const reset = req.rateLimit?.resetTime;
  const mins = reset
    ? Math.max(1, Math.ceil((reset.getTime() - Date.now()) / 60000))
    : Math.ceil(WINDOW_MS / 60000);
  return { error: `Too many requests. Please try again in about ${mins} minute${mins === 1 ? '' : 's'}.` };
};

const baseOptions = {
  windowMs: WINDOW_MS,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator,
  message: limitMessage,
};

// The three user-facing limiters below are built with chargeUnlessFailed: a response that
// finishes with 400 or more before the route started a paid call (paidCall.js) does not
// spend the budget, so a request rejected before any work is done costs nothing. Every
// other admitted request counts: a 2xx or 3xx, any answer given after a paid call
// started, and a request whose response never finishes. Mirrors feedbackLimiter.js.

// Question + lab-guide generation. Also fronted by checkQuota (10/day/user), so this
// is the burst limiter over that daily cap.
const aiGenerationLimiter = chargeUnlessFailed({ ...baseOptions, max: 10 });

// Topic generation, comment moderation, and the admin topic-similarity route.
// Topic generation is also limited per day by checkQuota.
const aiLimiter = chargeUnlessFailed({ ...baseOptions, max: 30 });

// The free-text study path (/api/compute-similarity) has its own 60/15min bucket. It
// fires once per free-text answer (FreeTextAnswerForm.js), so sharing aiLimiter's 30
// would throttle an ordinary study session. (Issue #66.)
const studyLimiter = chargeUnlessFailed({ ...baseOptions, max: 60 });

// POST /api/admin/check-validity/:questionId — a web_search + reasoning call, so it
// gets its own tight bucket rather than sharing aiLimiter's 30. (Issue #77.)
// 10/15min is above what the one-at-a-time admin UI can produce.
//
// No checkQuota here: an admin may legitimately check many questions in one sitting.
//
// skipFailedRequests: false, and a plain rateLimit() rather than chargeUnlessFailed:
// every admitted request keeps its hit, whatever status its response ends with and
// whether or not it finishes. On both admin endpoints the paid call is made before the
// response is written. (Issue #77.)
const adminAiLimiter = rateLimit({ ...baseOptions, max: 10, skipFailedRequests: false });

// PATCH /api/admin/topics/:id. Its OWN bucket rather than the shared aiLimiter, for a
// usability reason: the admin topic-similarity typeahead (GET /admin/topics/similar,
// adminTopicsMerge.js) also runs on aiLimiter, and it fires while the admin is typing
// the new name. Sharing one 30-request budget lets the typeahead starve the very save
// it was helping the admin compose — a 429 on the write, caused by the read. Charges on
// admission for the same reason as adminAiLimiter: the embedding is paid before the
// response. (Issue #77.)
const adminWriteLimiter = rateLimit({ ...baseOptions, max: 30, skipFailedRequests: false });

module.exports = {
  keyGenerator,
  aiGenerationLimiter,
  aiLimiter,
  studyLimiter,
  adminAiLimiter,
  adminWriteLimiter,
  WINDOW_MS,
};
