import React, { act } from 'react';
import PricingPage from './PricingPage';
import SubscriptionCancelledPage from './SubscriptionCancelledPage';
import {
  render, settle, click, find, text, alerts, reply, deferred, networkError,
} from '../testing/dom.testutil';

const mockAuthFetch = jest.fn();
jest.mock('../hooks/useAuthFetch', () => ({
  useAuthFetch: () => ({ authFetch: mockAuthFetch }),
}));
let mockMe;
jest.mock('../context/RolesContext', () => ({ useRoles: () => mockMe }));
let mockSignedIn;
const mockLoginRedirect = jest.fn();
jest.mock('@azure/msal-react', () => ({
  useIsAuthenticated: () => mockSignedIn,
  useMsal: () => ({ instance: { loginRedirect: mockLoginRedirect } }),
}));
jest.mock('react-router', () => ({
  Link: ({ to, children, ...rest }) => <a href={to} {...rest}>{children}</a>,
  Navigate: ({ to }) => <div data-testid="redirect">{to}</div>,
}));

const CHECKOUT_URL = 'https://checkout.stripe.com/c/pay/test';
const ON = { enabled: true, limit: 5, served: 1, unlimited: false };
const FREE = { paywall: ON, paywallReady: true, plan: 'free' };

const realLocation = window.location;
const realFetch = global.fetch;
let view;

beforeEach(() => {
  mockAuthFetch.mockReset();
  mockLoginRedirect.mockReset().mockResolvedValue(undefined);
  mockSignedIn = true;
  mockMe = FREE;
  delete window.location;
  window.location = { assign: jest.fn() };
});

afterEach(() => {
  view.unmount();
  window.location = realLocation;
  global.fetch = realFetch;
});

async function show(element = <PricingPage />) {
  view = await render(element);
  return view.container;
}

const redirect = (c) => find(c, '[data-testid="redirect"]')?.textContent ?? null;
const planButtons = (c) => [...c.querySelectorAll('.plan-btn')];

describe('signed in', () => {
  test.each([
    ['off', { enabled: false }],
    ['unknown', null],
  ])('a paywall that is %s sends both pages home', async (_, paywall) => {
    mockMe = { ...FREE, paywall };
    expect(redirect(await show())).toBe('/');
    view.unmount();
    expect(redirect(await show(<SubscriptionCancelledPage />))).toBe('/');
  });

  test('nothing is shown and nobody is sent away until the first read ends', async () => {
    mockMe = { paywall: { enabled: false }, paywallReady: false, plan: null };
    const c = await show();
    expect(c.innerHTML).toBe('');
  });

  test('a free user sees the limit from the server and both prices', async () => {
    mockMe = { ...FREE, paywall: { ...ON, limit: 7 } };
    const c = await show();
    expect(text(c)).toContain('7 questions a day');
    expect(text(c)).toContain('$10 a month');
    expect(text(c)).toContain('$80 a year');
    expect(text(c)).not.toContain('does not need a plan');
  });

  test('the buttons are disabled while checkout opens, then the browser goes to the url', async () => {
    const answer = deferred();
    mockAuthFetch.mockReturnValue(answer.promise);
    const c = await show();
    await click(planButtons(c)[1]);
    expect(planButtons(c).map((b) => b.disabled)).toEqual([true, true]);
    expect(JSON.parse(mockAuthFetch.mock.calls[0][1].body)).toEqual({ plan: 'annual' });
    expect(window.location.assign).not.toHaveBeenCalled();

    answer.resolve(await reply(200, { url: CHECKOUT_URL }));
    await settle();
    expect(window.location.assign.mock.calls).toEqual([[CHECKOUT_URL]]);
    expect(planButtons(c)[0].disabled).toBe(true);

    // Back from Stripe, the browser may restore the page as it was left.
    const shown = new Event('pageshow');
    shown.persisted = true;
    act(() => { window.dispatchEvent(shown); });
    expect(planButtons(c)[0].disabled).toBe(false);
  });

  test.each([
    ['a 409', () => reply(409, { error: 'already_subscribed' }), 'already has a subscription'],
    ['a 503', () => reply(503, { error: 'payments_unavailable' }), 'not available right now'],
    ['a network failure', () => networkError(), 'Checkout did not open. Please try again.'],
    ['a 200 without a url', () => reply(200, {}), 'Checkout did not open. Please try again.'],
    ['a 202 that carries a url', () => reply(202, { url: CHECKOUT_URL }), 'Checkout did not open. Please try again.'],
    ['a 500 that carries a url', () => reply(500, { url: CHECKOUT_URL }), 'Checkout did not open. Please try again.'],
  ])('%s shows a message, goes nowhere and enables the buttons again', async (_, answer, message) => {
    mockAuthFetch.mockImplementation(answer);
    const c = await show();
    await click(planButtons(c)[0]);
    expect(alerts(c)).toHaveLength(1);
    expect(alerts(c)[0]).toContain(message);
    expect(alerts(c)[0]).not.toContain('_');
    expect(window.location.assign).not.toHaveBeenCalled();
    expect(planButtons(c)[0].disabled).toBe(false);
  });

  test('a subscriber sees the plan and Manage subscription instead of prices', async () => {
    mockMe = { ...FREE, plan: 'subscribed', paywall: { ...ON, unlimited: true } };
    mockAuthFetch.mockImplementation(() => reply(404, { error: 'no_subscription' }));
    const c = await show();
    expect(text(c)).toContain('You are subscribed');
    expect(text(c)).not.toContain('$10');
    expect(planButtons(c).map((b) => b.textContent)).toEqual(['Manage subscription']);
    await click(planButtons(c)[0]);
    expect(alerts(c)).toEqual(['Subscription management did not open. It is not available for this account.']);
    expect(planButtons(c)[0].disabled).toBe(false);
  });

  test('a user who is unlimited without a plan is told so', async () => {
    mockMe = { ...FREE, paywall: { ...ON, unlimited: true } };
    expect(text(await show())).toContain('does not need a plan');
  });

  test('the cancelled page says nothing was charged and links back', async () => {
    const c = await show(<SubscriptionCancelledPage />);
    expect(text(c)).toContain('Nothing was charged.');
    expect(find(c, 'a[href="/pricing"]')).not.toBeNull();
  });
});

describe('signed out', () => {
  beforeEach(() => {
    mockSignedIn = false;
    mockMe = { paywall: { enabled: false }, paywallReady: true, plan: null };
  });

  test('an off paywall sends the visitor home', async () => {
    global.fetch = jest.fn(() => reply(200, { generation: 'running' }));
    expect(redirect(await show())).toBe('/');
  });

  test('the plans are shown, and a plan button starts sign-in instead of checkout', async () => {
    global.fetch = jest.fn(() => reply(200, { paywall: 'on' }));
    const c = await show();
    expect(text(c)).toContain('5 questions a day');
    expect(planButtons(c).map((b) => b.textContent)).toEqual(['Sign in to subscribe', 'Sign in to subscribe']);
    await click(planButtons(c)[0]);
    expect(mockLoginRedirect).toHaveBeenCalledTimes(1);
    expect(mockAuthFetch).not.toHaveBeenCalled();
  });

  test('a sign-in that does not open says so and can be tried again', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    global.fetch = jest.fn(() => reply(200, { paywall: 'on' }));
    mockLoginRedirect.mockRejectedValue(new Error('blocked'));
    const c = await show();
    await click(planButtons(c)[0]);
    expect(alerts(c)).toEqual(['Sign-in did not open. Please try again.']);
    expect(planButtons(c)[0].disabled).toBe(false);
    console.error.mockRestore();
  });
});
