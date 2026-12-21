import React from 'react';
import ProfilePage from './ProfilePage';
import {
  render, click, changeValue, button, find, text, reply, networkError,
} from '../testing/dom.testutil';

const mockAuthFetch = jest.fn();
jest.mock('../hooks/useAuthFetch', () => ({
  useAuthFetch: () => ({ authFetch: mockAuthFetch }),
}));
jest.mock('@azure/msal-react', () => ({
  useMsal: () => ({ instance: { logoutRedirect: () => {} }, accounts: [{ name: 'Pat Example', username: 'pat@example.com' }] }),
}));
jest.mock('react-router', () => ({ useNavigate: () => () => {} }));
jest.mock('./ProgressHistoryChart', () => () => null);

let unexpected;

function serve(writes = {}) {
  const queues = Object.fromEntries(Object.entries(writes).map(([k, v]) => [k, [...v]]));
  mockAuthFetch.mockImplementation((url, options = {}) => {
    const key = `${options.method || 'GET'} ${url.replace(/^.*?(\/api\/)/, '$1')}`;
    if (queues[key]) return queues[key].shift()();
    if (key === 'GET /api/profile/stats') return reply(200, { stats: {}, topics: [], goals: [] });
    if (key === 'GET /api/profile/confidence-history') return reply(200, { topics: [] });
    unexpected.push(key);
    return networkError();
  });
}

// The browser's push subscription. Tests set `existing` to start with reminders on.
// Plain functions, not jest.fn: the test runner resets mocks before every test.
const subscription = {
  endpoint: 'https://push.example.com/sub/1',
  toJSON: () => ({ endpoint: 'https://push.example.com/sub/1', keys: { p256dh: 'key', auth: 'secret' } }),
  unsubscribe: () => Promise.resolve(true),
};
let existing;

beforeAll(() => {
  process.env.REACT_APP_VAPID_PUBLIC_KEY = 'AAAA';
  window.Notification = { permission: 'granted', requestPermission: () => Promise.resolve('granted') };
  window.PushManager = function PushManager() {};
  window.matchMedia = () => ({ matches: false });
  Object.defineProperty(window.navigator, 'serviceWorker', {
    configurable: true,
    value: {
      ready: Promise.resolve({
        pushManager: {
          subscribe: () => Promise.resolve(subscription),
          getSubscription: () => Promise.resolve(existing ? subscription : null),
        },
      }),
    },
  });
});

let view;

beforeEach(() => {
  unexpected = [];
  existing = false;
  mockAuthFetch.mockReset();
});

afterEach(() => {
  view.unmount();
  expect(unexpected).toEqual([]);
});

test('turning reminders on when the server rejects it leaves them off and says so; the retry can succeed', async () => {
  serve({
    'POST /api/push/subscribe': [
      () => reply(500, { error: 'Database error.' }),
      () => reply(200, { ok: true }),
    ],
  });
  view = await render(<ProfilePage />);
  const c = view.container;
  await click(button(c, 'Enable daily reminders'));

  expect(text(c)).toContain('Daily reminders were not turned on. Please try again.');
  expect(text(c)).not.toContain('Remind me at');
  expect(button(c, 'Enable daily reminders')).not.toBeNull();

  await click(button(c, 'Enable daily reminders'));
  expect(text(c)).toContain('Remind me at');
  expect(text(c)).not.toContain('were not turned on');
});

test('a reminder time the server rejects is put back and says so; the next change clears it', async () => {
  existing = true;
  serve({
    'POST /api/push/subscribe': [
      () => networkError(),
      () => reply(200, { ok: true }),
    ],
  });
  view = await render(<ProfilePage />);
  const c = view.container;
  const hourSelect = () => find(c, '.profile-page select');
  expect(hourSelect().value).toBe('8');

  await changeValue(hourSelect(), '18');
  expect(text(c)).toContain('The reminder time was not saved. Please try again.');
  expect(hourSelect().value).toBe('8');

  await changeValue(hourSelect(), '19');
  expect(hourSelect().value).toBe('19');
  expect(text(c)).not.toContain('was not saved');
});
