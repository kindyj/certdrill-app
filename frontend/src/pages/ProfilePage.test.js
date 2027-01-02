import React from 'react';
import ProfilePage from './ProfilePage';
import {
  render, settle, click, changeValue, button, find, text, reply, deferred, networkError,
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

function figures(container) {
  return [...container.querySelectorAll('.profile-stat-value')].map((el) => el.textContent);
}

const NEVER_STUDIED = [
  'No exam goals set. Set one from the Study page.',
  'No topics studied yet. Head to the Study page to get started.',
  'Study today to start one',
];
const STATS_NOT_LOADED = [
  'Your exam goals could not be loaded. Reload the page to try again.',
  'Your topics could not be loaded. Reload the page to try again.',
];
const NO_HISTORY = 'No study history yet — answer some questions to see progress here.';
const HISTORY_NOT_LOADED = 'Your study history could not be loaded. Reload the page to try again.';

test.each([
  ['answered 500', () => reply(500, { error: 'Database query error' })],
  ['not answered', () => networkError()],
])('figures whose request is %s say they did not load, not that nothing was ever studied', async (_, answer) => {
  serve({ 'GET /api/profile/stats': [answer] });
  view = await render(<ProfilePage />);
  const shown = text(view.container);

  expect(figures(view.container)).toEqual(['–', '–', '–', '–', '–']);
  STATS_NOT_LOADED.forEach((message) => expect(shown).toContain(message));
  NEVER_STUDIED.forEach((message) => expect(shown).not.toContain(message));
  // The history is its own request, and it did load.
  expect(shown).toContain(NO_HISTORY);
});

test('a learner who has never studied sees zeros and where to start', async () => {
  serve();
  view = await render(<ProfilePage />);
  const shown = text(view.container);

  expect(figures(view.container)).toEqual(['0', '0%', '0', '0', '0']);
  NEVER_STUDIED.forEach((message) => expect(shown).toContain(message));
  expect(shown).toContain(NO_HISTORY);
  expect(shown).not.toContain('could not be loaded');
});

test('figures that load are shown, and until they do the page says it is loading', async () => {
  const stats = deferred();
  serve({ 'GET /api/profile/stats': [() => stats.promise] });
  view = await render(<ProfilePage />);
  const c = view.container;
  expect(figures(c)).toEqual(['…', '…', '…', '…', '…']);
  expect(text(c)).not.toContain('could not be loaded');

  stats.resolve(await reply(200, {
    stats: { total_answered: '10', total_correct: '8', study_days: '3', current_streak: '2', longest_streak: '4' },
    topics: [{ topic_id: 3, topic_name: 'Networking', questions_answered: '6', correct: '5', last_studied: '2026-12-01T00:00:00Z', vendor: 'Example' }],
    goals: [{ topic_id: 3, topic_name: 'Networking', goal_date: '2027-06-01T00:00:00Z' }],
  }));
  await settle();
  expect(figures(c)).toEqual(['10', '80%', '1', '3', '2']);
  expect(text(c)).toContain('Best 4');
  expect(c.querySelectorAll('.profile-goal-card')).toHaveLength(1);
  expect(c.querySelectorAll('.profile-cert-card')).toHaveLength(1);
});

test.each([
  ['answered 500', () => reply(500, { error: 'Database query error' })],
  ['not answered', () => networkError()],
])('a study history whose request is %s says it did not load, not that there is none', async (_, answer) => {
  serve({ 'GET /api/profile/confidence-history': [answer] });
  view = await render(<ProfilePage />);
  const shown = text(view.container);

  expect(shown).toContain(HISTORY_NOT_LOADED);
  expect(shown).not.toContain(NO_HISTORY);
  // The figures are their own request, and they did load.
  expect(figures(view.container)).toEqual(['0', '0%', '0', '0', '0']);
});

describe('two quick changes of the reminder time', () => {
  const SAVED = [200, { ok: true }];
  const FAILED = [500, { error: 'Database error.' }];
  const NOT_SAVED = 'The reminder time was not saved. Please try again.';

  // Changes the hour from 8 to 18 and at once to 19, with both saves still unanswered.
  async function changeTwice() {
    existing = true;
    const first = deferred();
    const second = deferred();
    serve({ 'POST /api/push/subscribe': [() => first.promise, () => second.promise] });
    view = await render(<ProfilePage />);
    const hourSelect = () => find(view.container, '.profile-page select');
    await changeValue(hourSelect(), '18');
    await changeValue(hourSelect(), '19');
    expect(sent('POST /api/push/subscribe').map((call) => call.body.notifyHour)).toEqual([18, 19]);
    const answer = async (save, [status, body]) => {
      save.resolve(await reply(status, body));
      await settle();
    };
    return { first, second, answer, hour: () => hourSelect().value };
  }

  test('the first fails after the second has saved: the select keeps the second', async () => {
    const { first, second, answer, hour } = await changeTwice();
    await answer(second, SAVED);
    await answer(first, FAILED);
    expect(hour()).toBe('19');
    expect(text(view.container)).not.toContain(NOT_SAVED);
  });

  test('the first fails before the second is answered: the select waits for the second', async () => {
    const { first, second, answer, hour } = await changeTwice();
    await answer(first, FAILED);
    expect(hour()).toBe('19');
    expect(text(view.container)).not.toContain(NOT_SAVED);
    await answer(second, FAILED);
    expect(hour()).toBe('8');
    expect(text(view.container)).toContain(NOT_SAVED);
  });

  test('the first saves and then the second fails: the select goes to the first', async () => {
    const { first, second, answer, hour } = await changeTwice();
    await answer(first, SAVED);
    expect(hour()).toBe('19');
    await answer(second, FAILED);
    expect(hour()).toBe('18');
    expect(text(view.container)).toContain(NOT_SAVED);
  });

  test('the second fails and then the first saves: the select goes to the first', async () => {
    const { first, second, answer, hour } = await changeTwice();
    await answer(second, FAILED);
    expect(hour()).toBe('8');
    await answer(first, SAVED);
    expect(hour()).toBe('18');
    expect(text(view.container)).toContain(NOT_SAVED);
  });

  test('both save and the first is answered last: the select keeps the second', async () => {
    const { first, second, answer, hour } = await changeTwice();
    await answer(second, SAVED);
    await answer(first, SAVED);
    expect(hour()).toBe('19');
  });
});

test('turning reminders on with no response leaves them off and says so', async () => {
  serve({ 'POST /api/push/subscribe': [() => networkError()] });
  view = await render(<ProfilePage />);
  const c = view.container;
  await click(button(c, 'Enable daily reminders'));
  expect(text(c)).toContain('Daily reminders were not turned on. Please try again.');
  expect(text(c)).not.toContain('Remind me at');
});
