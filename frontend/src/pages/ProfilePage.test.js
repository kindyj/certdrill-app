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
let mockCharted;
jest.mock('./ProgressHistoryChart', () => ({ topics }) => { mockCharted = topics; return null; });

let unexpected;

let calls;

function serve(writes = {}) {
  const queues = Object.fromEntries(Object.entries(writes).map(([k, v]) => [k, [...v]]));
  mockAuthFetch.mockImplementation((url, options = {}) => {
    const key = `${options.method || 'GET'} ${url.replace(/^.*?(\/api\/)/, '$1')}`;
    calls.push({ key, options, body: options.body ? JSON.parse(options.body) : undefined });
    if (queues[key]) return queues[key].shift()();
    if (key === 'GET /api/profile/stats') return reply(200, { stats: {}, topics: [], goals: [] });
    if (key === 'GET /api/profile/confidence-history') return reply(200, { topics: [] });
    unexpected.push(key);
    return networkError();
  });
}

function sent(key) {
  return calls.filter((call) => call.key === key);
}

const JSON_BODY = { 'Content-Type': 'application/json' };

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

let timezoneOffset;

beforeEach(() => {
  unexpected = [];
  calls = [];
  existing = false;
  mockAuthFetch.mockReset();
  // A fixed offset, so the request body does not depend on where the tests run.
  timezoneOffset = jest.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(300);
});

afterEach(() => {
  timezoneOffset.mockRestore();
  view.unmount();
  expect(unexpected).toEqual([]);
});

test('the confidence chart follows a total that falls, and carries the lower total forward', async () => {
  serve({
    'GET /api/profile/confidence-history': [() => reply(200, {
      window: { start: '2026-12-01', end: '2026-12-05' },
      topics: [{
        topic_id: 3,
        topic_name: 'Networking',
        data: [{ day: '2026-12-02', running_total: 5 }, { day: '2026-12-04', running_total: 2 }],
        accuracy: [{ day: '2026-12-02', answered: 2, correct: 2 }],
      }],
    })],
  });
  view = await render(<ProfilePage />);
  expect(mockCharted[0].series.map((d) => d.confidence)).toEqual([0, 5, 5, 2, 2]);
});

const SUBSCRIPTION_JSON = { endpoint: 'https://push.example.com/sub/1', keys: { p256dh: 'key', auth: 'secret' } };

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
  const subscribes = sent('POST /api/push/subscribe');
  expect(subscribes).toHaveLength(2);
  expect(subscribes[1].body).toEqual({ ...SUBSCRIPTION_JSON, notifyHour: 8, utcOffsetMinutes: 300 });
  expect(subscribes[1].options.headers).toEqual(JSON_BODY);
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
  // The message is a small line of its own under the controls.
  const message = [...c.querySelectorAll('p')].find((p) => p.textContent === 'The reminder time was not saved. Please try again.');
  expect(message.style.flexBasis).toBe('100%');
  expect(message.style.fontSize).toBe('0.78rem');
  expect(message.style.margin).toBe('0px');

  await changeValue(hourSelect(), '19');
  expect(hourSelect().value).toBe('19');
  expect(text(c)).not.toContain('was not saved');
  const saves = sent('POST /api/push/subscribe');
  expect(saves).toHaveLength(2);
  expect(saves[0].body).toEqual({ ...SUBSCRIPTION_JSON, notifyHour: 18, utcOffsetMinutes: 300 });
  expect(saves[0].options.headers).toEqual(JSON_BODY);
  expect(saves[1].body).toEqual({ ...SUBSCRIPTION_JSON, notifyHour: 19, utcOffsetMinutes: 300 });
});
