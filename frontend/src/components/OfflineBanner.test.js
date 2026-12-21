/* eslint-disable testing-library/no-unnecessary-act --
   These tests render with react-dom's createRoot, not Testing Library (not installed here);
   the rule takes root.render() for Testing Library's render. It needs act() so updates
   apply before each assertion. */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import OfflineBanner, { FIRST_MESSAGE_DELAY_MS } from './OfflineBanner';

// Tells React these tests drive updates through act().
window.IS_REACT_ACT_ENVIRONMENT = true;

let container;
let root;
let onLine;

beforeEach(() => {
  jest.useFakeTimers();
  onLine = jest.spyOn(window.navigator, 'onLine', 'get');
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  onLine.mockRestore();
  jest.useRealTimers();
});

// Renders, then lets the first-message delay pass.
function mount() {
  act(() => root.render(<OfflineBanner />));
  act(() => { jest.advanceTimersByTime(FIRST_MESSAGE_DELAY_MS); });
}

function goOffline() {
  onLine.mockReturnValue(false);
  act(() => { window.dispatchEvent(new Event('offline')); });
}

function goOnline() {
  onLine.mockReturnValue(true);
  act(() => { window.dispatchEvent(new Event('online')); });
}

const banner = () => container.querySelector('.offline-banner');
const region = () => container.querySelector('[role="status"]');

test('shows nothing while online', () => {
  onLine.mockReturnValue(true);
  mount();
  expect(banner()).toBeNull();
  expect(region()).not.toBeNull();
});

test('says the app is offline when the connection drops', () => {
  onLine.mockReturnValue(true);
  mount();

  goOffline();

  expect(banner()).not.toBeNull();
  expect(banner().textContent).toMatch(/You're offline/);
  expect(region().contains(banner())).toBe(true);
});

test('hides the message when the connection comes back', () => {
  onLine.mockReturnValue(true);
  mount();
  goOffline();
  expect(banner()).not.toBeNull();

  goOnline();

  expect(banner()).toBeNull();
});

test('a page opened while offline gets the empty status region first and the message after, so it can be announced', () => {
  onLine.mockReturnValue(false);
  act(() => root.render(<OfflineBanner />));

  expect(region()).not.toBeNull();
  expect(banner()).toBeNull();

  act(() => { jest.advanceTimersByTime(FIRST_MESSAGE_DELAY_MS - 1); });
  expect(banner()).toBeNull();

  act(() => { jest.advanceTimersByTime(1); });
  expect(banner()).not.toBeNull();
  expect(region().contains(banner())).toBe(true);
});
