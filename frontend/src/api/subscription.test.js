import {
  fetchPaywallOnForVisitor, isAllowanceSpent, isLimited, parsePaywall, readDailyLimit, requestCheckout, requestPortal,
} from './subscription';
import { reply, networkError, timeoutError } from '../testing/dom.testutil';

const URL_BODY = { url: 'https://checkout.stripe.com/c/pay/test' };

test.each([
  ['a response without the field', { roles: [] }, { enabled: false }],
  ['an off paywall', { paywall: { enabled: false } }, { enabled: false }],
  ['a lookup that failed', { paywall: null }, null],
  ['an on paywall', { paywall: { enabled: true, limit: 5, served: 2, unlimited: false } },
    { enabled: true, limit: 5, served: 2, unlimited: false }],
])('parsePaywall reads %s', (_, me, expected) => {
  expect(parsePaywall(me)).toEqual(expected);
});

test('only a user under an on paywall without unlimited access is limited', () => {
  expect(isLimited({ enabled: true, unlimited: false })).toBe(true);
  expect(isLimited({ enabled: true, unlimited: true })).toBe(false);
  expect(isLimited({ enabled: false })).toBe(false);
  expect(isLimited(null)).toBe(false);
  expect(isLimited(undefined)).toBe(false);
});

test('the allowance is spent only for a limited user who has been served all of it', () => {
  const paywall = { enabled: true, limit: 5, served: 5, unlimited: false };
  expect(isAllowanceSpent(paywall)).toBe(true);
  expect(isAllowanceSpent({ ...paywall, served: 4 })).toBe(false);
  expect(isAllowanceSpent({ ...paywall, unlimited: true })).toBe(false);
  expect(isAllowanceSpent({ enabled: false })).toBe(false);
  expect(isAllowanceSpent(null)).toBe(false);
});

test('readDailyLimit reads a 402 and leaves every other response alone', async () => {
  const body = { error: 'daily_limit_reached', limit: 5, served: 5, resetsAt: '2026-12-31T00:00:00Z' };
  expect(await readDailyLimit(await reply(402, body))).toEqual({ limit: 5, resetsAt: '2026-12-31T00:00:00Z' });
  // Still the limit answer when its body cannot be read.
  expect(await readDailyLimit(await reply(402))).toEqual({ limit: undefined, resetsAt: undefined });
  const ok = await reply(200, []);
  ok.json = jest.fn();
  expect(await readDailyLimit(ok)).toBeNull();
  expect(ok.json).not.toHaveBeenCalled();
});

describe('fetchPaywallOnForVisitor', () => {
  const realFetch = global.fetch;
  afterEach(() => { global.fetch = realFetch; });

  test.each([
    ['on', () => reply(200, { paywall: 'on' }), true],
    ['off', () => reply(200, { paywall: 'off' }), false],
    ['not reported', () => reply(200, { status: 'ok' }), false],
    ['unreadable', () => reply(502), false],
    ['in an error answer', () => reply(500, { paywall: 'on' }), false],
    ['unreachable', () => networkError(), false],
  ])('a paywall that is %s', async (_, answer, expected) => {
    global.fetch = jest.fn(answer);
    expect(await fetchPaywallOnForVisitor()).toBe(expected);
  });

  test('a server that does not answer within 5 seconds counts as off', async () => {
    jest.useFakeTimers();
    try {
      global.fetch = jest.fn((url, { signal }) => new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => timeoutError().catch(reject));
      }));
      const answer = fetchPaywallOnForVisitor();
      const { signal } = global.fetch.mock.calls[0][1];
      jest.advanceTimersByTime(4900);
      expect(signal.aborted).toBe(false);
      jest.advanceTimersByTime(200);
      expect(await answer).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });
});

test('requestCheckout posts the plan key and returns the url', async () => {
  const authFetch = jest.fn(() => reply(200, URL_BODY));
  expect(await requestCheckout(authFetch, 'annual')).toEqual({ ok: true, url: URL_BODY.url });
  const [url, options] = authFetch.mock.calls[0];
  expect(url).toMatch(/\/api\/stripe\/checkout$/);
  expect(options.method).toBe('POST');
  expect(options.headers).toEqual({ 'Content-Type': 'application/json' });
  expect(JSON.parse(options.body)).toEqual({ plan: 'annual' });
});

test.each([
  ['409', () => reply(409, { error: 'already_subscribed' }), 'This account already has a subscription. Reload the page to see it.'],
  ['429', () => reply(429, { error: 'Too many requests. Please try again in about 9 minutes.' }), 'Checkout did not open. Too many requests. Please try again in about 9 minutes.'],
  ['429 without a sentence', () => reply(429, { error: { code: 1 } }), 'Checkout did not open. Please try again.'],
  ['503', () => reply(503, { error: 'payments_unavailable' }), 'Checkout did not open. Payments are not available right now. Please try again later.'],
  ['500', () => reply(500, { error: 'boom' }), 'Checkout did not open. Please try again.'],
  ['network failure', () => networkError(), 'Checkout did not open. Please try again.'],
  ['timeout', () => timeoutError(), 'Checkout did not open. The request timed out. Please try again.'],
  ['200 without a url', () => reply(200, {}), 'Checkout did not open. Please try again.'],
  ['200 with an address that is not https', () => reply(200, { url: 'javascript:alert(1)' }), 'Checkout did not open. Please try again.'], // eslint-disable-line no-script-url
])('requestCheckout gives a message for a %s', async (_, answer, message) => {
  expect(await requestCheckout(answer, 'monthly')).toMatchObject({ ok: false, message });
});

test.each([
  ['404 for no subscription', () => reply(404, { error: 'no_subscription' }), 'Subscription management did not open. It is not available for this account.'],
  ['404 from a server without the route', () => reply(404), 'Subscription management did not open. It is not available for this account.'],
  ['429', () => reply(429, { error: 'Too many requests. Please try again in about 1 minute.' }), 'Subscription management did not open. Too many requests. Please try again in about 1 minute.'],
  ['503', () => reply(503, { error: 'payments_unavailable' }), 'Subscription management did not open. It is not available right now. Please try again later.'],
])('requestPortal gives a message for a %s', async (_, answer, message) => {
  expect(await requestPortal(answer)).toMatchObject({ ok: false, message });
});
