import { useSyncExternalStore } from 'react';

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
//   installed    installed during this visit

export const INSTALL_DISMISSED_KEY = 'install-prompt-dismissed';

// `storage` is null where the browser has storage turned off, and throws on use where it
// blocks it (some private modes). Either way a decline is remembered for this visit only.
function readDismissed(storage) {
  try {
    return storage.getItem(INSTALL_DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}

function writeDismissed(storage) {
  try {
    storage.setItem(INSTALL_DISMISSED_KEY, '1');
  } catch {
    // remembered for this visit only, by the 'dismissed' state
  }
}

export function createInstallPrompt(win, storage) {
  let deferred = null;
  let state = readDismissed(storage) ? 'dismissed' : 'unavailable';
  const listeners = new Set();

  const set = (next) => {
    state = next;
    listeners.forEach((l) => l());
  };

  win.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferred = e;
    const runningInstalled = win.matchMedia('(display-mode: standalone)').matches;
    if (state === 'unavailable' && !runningInstalled) set('available');
  });

  win.addEventListener('appinstalled', () => set('installed'));

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    // Opens the browser's install dialog. An event can be prompted only once, so the
    // state leaves 'available' before the dialog opens.
    async prompt() {
      if (state !== 'available') return;
      const e = deferred;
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

// Reading window.localStorage throws where the browser blocks storage for the site.
function defaultStorage() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

// One store for the page, created when this module loads. The browser can fire the event
// before React has rendered (index.js waits for MSAL first), so the listener must already
// be there.
export const installPrompt = createInstallPrompt(window, defaultStorage());

export function useInstallPrompt(store = installPrompt) {
  const state = useSyncExternalStore(store.subscribe, store.getState);
  return { canInstall: state === 'available', promptInstall: store.prompt };
}
