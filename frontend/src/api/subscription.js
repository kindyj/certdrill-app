// Everything the frontend knows about the paywall's API: field names, statuses, error codes
// and the words shown for each. Components use what this module returns and never read a
// paywall response themselves.
import { readJson } from './readJson';
import { settleWrite } from './settleWrite';

const API = process.env.REACT_APP_API_URL;
const REDIRECT_TIMEOUT_MS = 20000;
const HEALTH_TIMEOUT_MS = 5000;

const OFF = { enabled: false };

/**
 * The `paywall` field of GET /api/me.
 *
 * @returns {object|null} { enabled: false } when the paywall is off or the response has no
 *   such field (a backend that predates it); null when the server could not look it up;
 *   otherwise { enabled: true, limit, served, unlimited }
 */
export function parsePaywall(me) {
  if (me?.paywall === null) return null;
  if (me?.paywall?.enabled !== true) return OFF;
  const { limit, served, unlimited } = me.paywall;
  return { enabled: true, limit, served, unlimited: unlimited === true };
}

// Whether this user has a daily question limit.
export function isLimited(paywall) {
  return paywall?.enabled === true && !paywall.unlimited;
}

// Whether a limited user has had every new question the server will send today. The server
// can still send again the ones it already sent.
export function isAllowanceSpent(paywall) {
  return isLimited(paywall) && paywall.served >= paywall.limit;
}

/**
 * Whether the paywall is on, for a visitor who is not signed in and so cannot read
 * GET /api/me. GET /health is public and carries `paywall: 'on' | 'off'`. A response
 * without the field, or none within 5 seconds, counts as off.
 */
export async function fetchPaywallOnForVisitor() {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
  try {
    const body = await readJson(fetch(`${API}/health`, { signal: controller.signal }));
    return body?.paywall === 'on';
  } catch {
    return false;
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * The daily limit answer of the study question routes. Call it before treating a response
 * as failed.
 *
 * @returns {Promise<object|null>} { limit, resetsAt } when the response says the user has no
 *   question left today, otherwise null with the body left unread
 */
export async function readDailyLimit(res) {
  if (res.status !== 402) return null;
  const body = await res.json().catch(() => null);
  return { limit: body?.limit, resetsAt: body?.resetsAt };
}

// A 429 is not in these lists: its `error` text says how long to wait, and settleWrite
// already puts that text in the message.
const CHECKOUT_FAILED = 'Checkout did not open.';
const CHECKOUT_MESSAGES = {
  409: 'This account already has a subscription. Reload the page to see it.',
  503: `${CHECKOUT_FAILED} Payments are not available right now. Please try again later.`,
};

const PORTAL_FAILED = 'Subscription management did not open.';
const PORTAL_MESSAGES = {
  404: `${PORTAL_FAILED} It is not available for this account.`,
  503: `${PORTAL_FAILED} It is not available right now. Please try again later.`,
};

// Asks the server for a Stripe page. Never rejects: { ok: true, url } or
// { ok: false, status, message }, with status null when no response arrived.
async function requestStripeUrl(authFetch, path, body, failure, messages) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), REDIRECT_TIMEOUT_MS);
  const options = { method: 'POST', signal: controller.signal };
  if (body) {
    options.headers = { 'Content-Type': 'application/json' };
    options.body = JSON.stringify(body);
  }
  const result = await settleWrite(authFetch(`${API}${path}`, options), failure);
  clearTimeout(timeoutId);
  if (result.status === 200 && typeof result.data.url === 'string' && result.data.url.startsWith('https://')) {
    return { ok: true, url: result.data.url };
  }
  return {
    ok: false,
    status: result.status,
    message: messages[result.status] || result.message || `${failure} Please try again.`,
  };
}

export function requestCheckout(authFetch, plan) {
  return requestStripeUrl(authFetch, '/api/stripe/checkout', { plan }, CHECKOUT_FAILED, CHECKOUT_MESSAGES);
}

export function requestPortal(authFetch) {
  return requestStripeUrl(authFetch, '/api/stripe/portal', null, PORTAL_FAILED, PORTAL_MESSAGES);
}
