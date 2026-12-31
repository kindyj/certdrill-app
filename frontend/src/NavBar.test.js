import React from 'react';
import NavBar from './NavBar';
import { render, click, button, find, text, alerts, reply } from './testing/dom.testutil';

const mockAuthFetch = jest.fn();
jest.mock('./hooks/useAuthFetch', () => ({ useAuthFetch: () => ({ authFetch: mockAuthFetch }) }));
let mockMe;
jest.mock('./context/RolesContext', () => ({ useRoles: () => mockMe }));
let mockSignedIn;
jest.mock('@azure/msal-react', () => ({
  useIsAuthenticated: () => mockSignedIn,
  useMsal: () => ({ instance: {} }),
}));
jest.mock('./components/InstallAppItem', () => () => null);
jest.mock('react-router', () => ({
  Link: ({ to, children, ...rest }) => <a href={to} {...rest}>{children}</a>,
  useLocation: () => ({ pathname: '/study' }),
}));

const ON = { enabled: true, limit: 5, served: 1, unlimited: false };
let view;

async function show(me, signedIn = true) {
  mockMe = { isAdmin: false, ...me };
  mockSignedIn = signedIn;
  view = await render(<NavBar />);
  return view.container;
}

afterEach(() => {
  view.unmount();
  mockAuthFetch.mockReset();
});

test.each([
  ['a context without the paywall', {}],
  ['an off paywall, free', { paywall: { enabled: false }, plan: 'free' }],
  ['an off paywall, subscribed', { paywall: { enabled: false }, plan: 'subscribed' }],
  ['a failed paywall lookup', { paywall: null, plan: 'free' }],
  ['a failed plan lookup', { paywall: ON, plan: null }],
  ['a user who is unlimited without a plan', { paywall: { ...ON, unlimited: true }, plan: 'free' }],
])('shows neither entry for %s', async (_, me) => {
  const c = await show(me);
  expect(text(c)).not.toContain('Upgrade');
  expect(text(c)).not.toContain('Manage subscription');
});

test('a limited user gets Upgrade, which leads to pricing', async () => {
  const c = await show({ paywall: ON, plan: 'free' });
  expect(find(c, 'a[href="/pricing"]').textContent).toBe('Upgrade');
  expect(text(c)).not.toContain('Manage subscription');
});

test('a subscriber gets Manage subscription, and a failure shows a message that can be dismissed', async () => {
  mockAuthFetch.mockImplementation(() => reply(503, { error: 'payments_unavailable' }));
  const c = await show({ paywall: { ...ON, unlimited: true }, plan: 'subscribed' });
  expect(text(c)).not.toContain('Upgrade');
  await click(button(c, 'Manage subscription'));
  expect(mockAuthFetch.mock.calls[0][0]).toMatch(/\/api\/stripe\/portal$/);
  expect(alerts(c)).toHaveLength(1);
  expect(button(c, 'Manage subscription').disabled).toBe(false);
  await click(find(c, '.navbar-message button'));
  expect(alerts(c)).toEqual([]);
});
