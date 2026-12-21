/* eslint-disable testing-library/no-unnecessary-act --
   These tests render with react-dom's createRoot, not Testing Library (not installed here);
   the rule takes root.render() for Testing Library's render. It needs act() so updates
   apply before each assertion. */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import OfflineBanner from './OfflineBanner';

// Tells React these tests drive updates through act().
window.IS_REACT_ACT_ENVIRONMENT = true;

let container;
let root;
let onLine;

beforeEach(() => {
  onLine = jest.spyOn(window.navigator, 'onLine', 'get');
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  onLine.mockRestore();
});

function goOffline() {
  onLine.mockReturnValue(false);
  act(() => { window.dispatchEvent(new Event('offline')); });
}

function goOnline() {
  onLine.mockReturnValue(true);
  act(() => { window.dispatchEvent(new Event('online')); });
}

const banner = () => container.querySelector('.offline-banner');

test('shows nothing while online', () => {
  onLine.mockReturnValue(true);
  act(() => root.render(<OfflineBanner />));
  expect(banner()).toBeNull();
  expect(container.querySelector('[role="status"]')).not.toBeNull();
});

test('says the app is offline when the connection drops', () => {
  onLine.mockReturnValue(true);
  act(() => root.render(<OfflineBanner />));

  goOffline();

  expect(banner()).not.toBeNull();
  expect(banner().textContent).toMatch(/You're offline/);
  expect(container.querySelector('[role="status"]').contains(banner())).toBe(true);
});

test('hides the message when the connection comes back', () => {
  onLine.mockReturnValue(true);
  act(() => root.render(<OfflineBanner />));
  goOffline();
  expect(banner()).not.toBeNull();

  goOnline();

  expect(banner()).toBeNull();
});

test('shows the message for a page opened while already offline', () => {
  onLine.mockReturnValue(false);
  act(() => root.render(<OfflineBanner />));
  expect(banner()).not.toBeNull();
});
