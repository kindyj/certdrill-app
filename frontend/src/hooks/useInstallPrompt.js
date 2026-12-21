import { useCallback, useSyncExternalStore } from 'react';

// Offers "Install app" when the browser says CertDrill can be installed.
//
// Chrome and Edge fire `beforeinstallprompt` when the site is installable and not yet
// installed. Its default is the browser's own install banner; preventing it keeps that
// banner away and keeps the event, whose prompt() opens the install dialog later, from a
// button the user chooses to press. Safari and Firefox never fire it, so nothing is
// offered there.
//
// States:
//   unavailable  no event yet, or the event has been used
//   available    an event is held and can be prompted
//   dismissed    the user declined the install dialog; remembered in localStorage
//   installed    running as the installed app, or installed during this visit

export const INSTALL_DISMISSED_KEY = 'install-prompt-dismissed';

function isRunningInstalled(win) {
  if (win.navigator && win.navigator.standalone === true) return true; // iOS
  return typeof win.matchMedia === 'function'
    && win.matchMedia('(display-mode: standalone)').matches;
}

function readDismissed(storage) {
  try {
    return storage.getItem(INSTALL_DISMISSED_KEY) === '1';
  } catch {
    return false; // storage blocked: treat as not dismissed
  }
}

function writeDismissed(storage) {
  try {
    storage.setItem(INSTALL_DISMISSED_KEY, '1');
  } catch {
    // storage blocked: the dismissal lasts for this visit only
  }
}

export function createInstallPrompt(win, storage) {
  let deferred = null;
  let state = isRunningInstalled(win)
    ? 'installed'
    : readDismissed(storage) ? 'dismissed' : 'unavailable';
  const listeners = new Set();

  const set = (next) => {
    if (next === state) return;
    state = next;
    listeners.forEach((l) => l());
  };

  win.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferred = e;
    if (state === 'unavailable') set('available');
  });

  win.addEventListener('appinstalled', () => {
    deferred = null;
    set('installed');
  });

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    // Opens the browser's install dialog. An event can be prompted only once, so it is
    // released before the dialog opens.
    async prompt() {
      if (state !== 'available' || !deferred) return;
      const e = deferred;
      deferred = null;
      set('unavailable');
      try {
        await e.prompt();
        const { outcome } = await e.userChoice;
        if (outcome === 'accepted') {
          set('installed');
        } else {
          writeDismissed(storage);
          set('dismissed');
        }
      } catch {
        // The browser refused to show the dialog; offer it again if it sends a new event.
      }
    },
  };
}

function defaultStorage() {
  try {
    return window.localStorage;
  } catch {
    return { getItem: () => null, setItem: () => {} };
  }
}

// One store for the page, created when this module loads. The browser can fire the event
// before React has rendered (index.js waits for MSAL first), so the listener must already
// be there.
export const installPrompt = typeof window === 'undefined'
  ? null
  : createInstallPrompt(window, defaultStorage());

const noStore = { getState: () => 'unavailable', subscribe: () => () => {}, prompt: async () => {} };

export function useInstallPrompt(store = installPrompt) {
  const s = store || noStore;
  const state = useSyncExternalStore(s.subscribe, s.getState, () => 'unavailable');
  const promptInstall = useCallback(() => s.prompt(), [s]);
  return { canInstall: state === 'available', promptInstall };
}
