// The page store is created when the module loads, so these tests load a fresh copy of the
// module after changing what the window offers.

function installEvent(outcome) {
  const e = new Event('beforeinstallprompt', { cancelable: true });
  e.prompt = jest.fn(() => Promise.resolve());
  e.userChoice = Promise.resolve({ outcome, platform: 'web' });
  return e;
}

function loadModule() {
  let mod;
  jest.isolateModules(() => {
    mod = require('./useInstallPrompt');
  });
  return mod;
}

let localStorageProperty;

beforeEach(() => {
  window.matchMedia = () => ({ matches: false }); // jsdom has no matchMedia
  localStorageProperty = Object.getOwnPropertyDescriptor(window, 'localStorage');
});

afterEach(() => {
  delete window.matchMedia;
  Object.defineProperty(window, 'localStorage', localStorageProperty);
});

test('loads, and offers and declines the install, where reading localStorage throws', async () => {
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    get() { throw new DOMException('Access is denied for this document.', 'SecurityError'); },
  });

  const { installPrompt } = loadModule();
  const e = installEvent('dismissed');
  window.dispatchEvent(e);
  expect(installPrompt.getState()).toBe('available');

  await installPrompt.prompt();

  expect(e.prompt).toHaveBeenCalledTimes(1);
  expect(installPrompt.getState()).toBe('dismissed');
});
