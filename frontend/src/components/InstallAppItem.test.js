/* eslint-disable testing-library/no-unnecessary-act --
   These tests render with react-dom's createRoot, not Testing Library (not installed here);
   the rule takes root.render() for Testing Library's render. It needs act() so updates
   apply before each assertion. */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import InstallAppItem from './InstallAppItem';
import { createInstallPrompt, INSTALL_DISMISSED_KEY } from '../hooks/useInstallPrompt';

// Tells React these tests drive updates through act().
window.IS_REACT_ACT_ENVIRONMENT = true;

// A stand-in for the browser window: an event target with the display-mode query the
// store uses to tell whether the site is already running as the installed app.
function fakeWindow({ standalone = false } = {}) {
  const win = new EventTarget();
  win.matchMedia = (query) => ({ matches: standalone && query === '(display-mode: standalone)' });
  return win;
}

function fakeStorage() {
  const values = new Map();
  return {
    getItem: (k) => (values.has(k) ? values.get(k) : null),
    setItem: (k, v) => values.set(k, String(v)),
  };
}

// What Chrome and Edge send: a cancelable event whose prompt() opens the install dialog
// and whose userChoice settles with what the user picked.
function installEvent(outcome) {
  const e = new Event('beforeinstallprompt', { cancelable: true });
  e.prompt = jest.fn(() => Promise.resolve());
  e.userChoice = Promise.resolve({ outcome, platform: 'web' });
  return e;
}

let container;
let root;

beforeEach(() => {
  container = document.createElement('ul');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function render(store, props = {}) {
  act(() => root.render(<InstallAppItem store={store} {...props} />));
}

const button = () => container.querySelector('button');

// Clicks, then lets the dialog's promises settle before checking the result.
async function click() {
  await act(async () => {
    button().click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

test('offers nothing until the browser says the app can be installed', () => {
  const store = createInstallPrompt(fakeWindow(), fakeStorage());
  render(store);
  expect(button()).toBeNull();
});

test('offers "Install app" once the browser sends its install event, and keeps the browser banner away', () => {
  const win = fakeWindow();
  const store = createInstallPrompt(win, fakeStorage());
  render(store);

  const e = installEvent('accepted');
  act(() => { win.dispatchEvent(e); });

  expect(e.defaultPrevented).toBe(true);
  expect(button()).not.toBeNull();
  expect(button().textContent).toBe('Install app');
});

test('pressing it opens the install dialog once, closes the menu, and accepting hides it', async () => {
  const win = fakeWindow();
  const store = createInstallPrompt(win, fakeStorage());
  const onSelect = jest.fn();
  render(store, { onSelect });
  const e = installEvent('accepted');
  act(() => { win.dispatchEvent(e); });

  await click();

  expect(e.prompt).toHaveBeenCalledTimes(1);
  expect(onSelect).toHaveBeenCalledTimes(1);
  expect(button()).toBeNull();
  expect(store.getState()).toBe('installed');

  // The event has been used; asking again does not reopen the dialog.
  await act(() => store.prompt());
  expect(e.prompt).toHaveBeenCalledTimes(1);
});

test('declining the dialog hides it and keeps it hidden on the next visit', async () => {
  const storage = fakeStorage();
  const win = fakeWindow();
  const store = createInstallPrompt(win, storage);
  render(store);
  act(() => { win.dispatchEvent(installEvent('dismissed')); });

  await click();

  expect(button()).toBeNull();
  expect(storage.getItem(INSTALL_DISMISSED_KEY)).toBe('1');

  // A new page load: a fresh store over the same storage, and the browser offers again.
  const nextWin = fakeWindow();
  const nextStore = createInstallPrompt(nextWin, storage);
  render(nextStore);
  const again = installEvent('accepted');
  act(() => { nextWin.dispatchEvent(again); });

  expect(again.defaultPrevented).toBe(true);
  expect(button()).toBeNull();
});

test('hides it when the app is installed some other way, such as from the browser menu', () => {
  const win = fakeWindow();
  const store = createInstallPrompt(win, fakeStorage());
  render(store);
  act(() => { win.dispatchEvent(installEvent('accepted')); });
  expect(button()).not.toBeNull();

  act(() => { win.dispatchEvent(new Event('appinstalled')); });

  expect(button()).toBeNull();
});

test('offers nothing inside the installed app', () => {
  const win = fakeWindow({ standalone: true });
  const store = createInstallPrompt(win, fakeStorage());
  render(store);

  act(() => { win.dispatchEvent(installEvent('accepted')); });

  expect(button()).toBeNull();
});

test('offers it again if the browser could not open the dialog and sends a new event', async () => {
  const win = fakeWindow();
  const store = createInstallPrompt(win, fakeStorage());
  render(store);
  const failing = installEvent('accepted');
  failing.prompt = jest.fn(() => Promise.reject(new Error('not allowed')));
  act(() => { win.dispatchEvent(failing); });

  // The button does not wait for the dialog, so a refusal must settle quietly rather than
  // reach the page as an unhandled rejection.
  await act(async () => {
    await expect(store.prompt()).resolves.toBeUndefined();
  });
  expect(failing.prompt).toHaveBeenCalledTimes(1);
  expect(button()).toBeNull();

  act(() => { win.dispatchEvent(installEvent('accepted')); });
  expect(button()).not.toBeNull();
});

const blockedStorage = {
  getItem() { throw new DOMException('The operation is insecure.', 'SecurityError'); },
  setItem() { throw new DOMException('The quota has been exceeded.', 'QuotaExceededError'); },
};

test.each([
  ['throws on every read and write', blockedStorage],
  ['is turned off (null)', null],
])('works where browser storage %s: offered, and a decline hides it for the rest of the visit', async (_, storage) => {
  const win = fakeWindow();
  const store = createInstallPrompt(win, storage);
  render(store);
  act(() => { win.dispatchEvent(installEvent('dismissed')); });
  expect(button()).not.toBeNull();

  await click();

  expect(button()).toBeNull();
  expect(store.getState()).toBe('dismissed');
  act(() => { win.dispatchEvent(installEvent('accepted')); });
  expect(button()).toBeNull();
});

// NavBar renders the entry with no store, so it uses the one the module creates on the
// real window when it loads.
describe('the page store', () => {
  beforeEach(() => {
    window.matchMedia = () => ({ matches: false }); // jsdom has no matchMedia
  });

  afterEach(() => {
    delete window.matchMedia;
    window.localStorage.clear();
  });

  test('the browser event on window offers the entry, and a decline is kept in localStorage', async () => {
    act(() => root.render(<InstallAppItem />));
    expect(button()).toBeNull();

    const e = installEvent('dismissed');
    act(() => { window.dispatchEvent(e); });

    expect(e.defaultPrevented).toBe(true);
    expect(button()).not.toBeNull();

    await click();

    expect(e.prompt).toHaveBeenCalledTimes(1);
    expect(button()).toBeNull();
    expect(window.localStorage.getItem(INSTALL_DISMISSED_KEY)).toBe('1');
  });
});
