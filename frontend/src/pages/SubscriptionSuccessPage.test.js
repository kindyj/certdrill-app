import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import SubscriptionSuccessPage, { POLL_INTERVAL_MS, POLL_LIMIT } from './SubscriptionSuccessPage';
import { RolesProvider } from '../context/RolesContext';
import { button, text, reply, networkError } from '../testing/dom.testutil';

// Runs with the real RolesProvider, so what is tested is GET /api/me deciding the page.

let mockAnswer;
let mockReads;
// One function for every render, as useAuthFetch's callers may keep it.
const mockAuthFetch = (url) => {
  if (!url.endsWith('/api/me')) return Promise.reject(new Error(`unexpected ${url}`));
  mockReads += 1;
  return mockAnswer();
};
jest.mock('@azure/msal-react', () => ({ useIsAuthenticated: () => true }));
jest.mock('../hooks/useAuthFetch', () => ({ useAuthFetch: () => ({ authFetch: mockAuthFetch }) }));
jest.mock('react-router', () => ({
  Link: ({ to, children, ...rest }) => <a href={to} {...rest}>{children}</a>,
  Navigate: ({ to }) => <div>redirect {to}</div>,
}));

const me = (plan) => () => reply(200, {
  roles: [], plan, paywall: { enabled: true, limit: 5, served: 0, unlimited: plan === 'subscribed' },
});

let container;
let root;

async function flush(ms = 0) {
  await act(async () => {
    jest.advanceTimersByTime(ms);
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  });
}

async function show() {
  container = document.createElement('div');
  root = createRoot(container);
  // react-dom's root.render needs act; the rule takes any render call for Testing Library's,
  // which this project does not use.
  // eslint-disable-next-line testing-library/no-unnecessary-act
  act(() => root.render(<RolesProvider><SubscriptionSuccessPage /></RolesProvider>));
  await flush();
  return container;
}

beforeEach(() => {
  jest.useFakeTimers();
  mockReads = 0;
});

afterEach(() => {
  act(() => root.unmount());
  jest.useRealTimers();
});

test('says it is confirming until the server reports the plan', async () => {
  mockAnswer = me('free');
  const c = await show();
  expect(text(c)).toContain('Confirming your payment');
  await flush(POLL_INTERVAL_MS);
  expect(text(c)).toContain('Confirming your payment');
  expect(text(c)).not.toContain('You are subscribed');

  mockAnswer = me('subscribed');
  await flush(POLL_INTERVAL_MS);
  expect(text(c)).toContain('You are subscribed');
  const reads = mockReads;
  await flush(POLL_INTERVAL_MS * 5);
  expect(mockReads).toBe(reads);
});

test('stops after its last read, says so, and Check again starts over', async () => {
  mockAnswer = me('free');
  const c = await show();
  for (let i = 0; i < POLL_LIMIT; i += 1) await flush(POLL_INTERVAL_MS);
  expect(text(c)).toContain('Not confirmed yet');
  expect(text(c)).not.toContain('You are subscribed');
  expect(mockReads).toBe(1 + POLL_LIMIT);
  await flush(POLL_INTERVAL_MS * 5);
  expect(mockReads).toBe(1 + POLL_LIMIT);

  mockAnswer = me('subscribed');
  act(() => button(c, 'Check again').click());
  expect(text(c)).toContain('Confirming your payment');
  await flush(POLL_INTERVAL_MS);
  expect(text(c)).toContain('You are subscribed');
});

test('a read that fails neither confirms nor leaves the page', async () => {
  const error = jest.spyOn(console, 'error').mockImplementation(() => {});
  mockAnswer = networkError;
  const c = await show();
  await flush(POLL_INTERVAL_MS);
  expect(text(c)).toContain('Confirming your payment');
  mockAnswer = me('subscribed');
  await flush(POLL_INTERVAL_MS);
  expect(text(c)).toContain('You are subscribed');
  error.mockRestore();
});

test.each([
  ['is off', { roles: [], plan: 'free', paywall: { enabled: false } }],
  ['is not reported', { roles: [], plan: 'free' }],
])('goes home when the paywall %s', async (_, body) => {
  mockAnswer = () => reply(200, body);
  expect(text(await show())).toBe('redirect /');
});
