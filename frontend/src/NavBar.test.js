import React from 'react';
import fs from 'fs';
import path from 'path';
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

describe('the theme', () => {
  let sheet;
  let meta;

  // The page's real colour variables, and a meta tag in a colour neither theme uses.
  beforeEach(() => {
    sheet = document.createElement('style');
    // jsdom does not match :root when it computes custom properties; html is the same element.
    sheet.textContent = fs.readFileSync(path.join(__dirname, 'index.css'), 'utf8').replace(/:root/g, 'html');
    meta = document.createElement('meta');
    meta.name = 'theme-color';
    meta.content = '#123456';
    document.head.append(sheet, meta);
  });

  afterEach(() => {
    sheet.remove();
    meta.remove();
    localStorage.clear();
    document.documentElement.removeAttribute('data-theme');
  });

  const menuEntry = (c) => find(c, '.navbar-theme-item button');
  const barToggle = (c) => find(c, '.navbar-theme-btn');
  const theme = () => document.documentElement.getAttribute('data-theme');

  test('starts dark, and the menu entry switches it, stores it and closes the menu', async () => {
    const c = await show({});
    expect(theme()).toBe('dark');
    expect(menuEntry(c).textContent).toBe('Light mode');

    await click(find(c, '.navbar-hamburger'));
    await click(menuEntry(c));

    expect(theme()).toBe('light');
    expect(localStorage.getItem('ui-theme')).toBe('light');
    expect(menuEntry(c).textContent).toBe('Dark mode');
    expect(find(c, '.navbar-hamburger').getAttribute('aria-expanded')).toBe('false');
  });

  test('the menu entry and the bar toggle are one setting', async () => {
    const c = await show({});
    await click(menuEntry(c));
    expect(barToggle(c).getAttribute('aria-label')).toBe('Switch to dark mode');

    await click(barToggle(c));
    expect(theme()).toBe('dark');
    expect(localStorage.getItem('ui-theme')).toBe('dark');
    expect(menuEntry(c).textContent).toBe('Light mode');
  });

  test('the browser toolbar colour is the navigation bar colour of the theme', async () => {
    const c = await show({});
    expect(meta.content).toBe('#080a12');

    await click(menuEntry(c));
    expect(meta.content).toBe('#f8fafc');

    await click(barToggle(c));
    expect(meta.content).toBe('#080a12');
  });

  test('the page and the manifest start with the dark theme\'s toolbar colour', async () => {
    const read = (name) => fs.readFileSync(path.join(__dirname, '..', 'public', name), 'utf8');
    await show({});
    expect(read('index.html')).toContain(`<meta name="theme-color" content="${meta.content}" />`);
    expect(JSON.parse(read('manifest.json')).theme_color).toBe(meta.content);
  });

  test('a stored light theme colours the toolbar on opening', async () => {
    localStorage.setItem('ui-theme', 'light');
    await show({});
    expect(meta.content).toBe('#f8fafc');
  });
});
