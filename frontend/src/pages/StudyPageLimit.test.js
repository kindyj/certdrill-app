import React from 'react';
import Study from './StudyPage';
import { describeReset } from '../components/UpgradePrompt';
import {
  render, click, button, find, text, alerts, reply, networkError,
} from '../testing/dom.testutil';

// The Study page for a user with a daily limit, against a stand-in for the server's routes.

const mockAuthFetch = jest.fn();
jest.mock('../hooks/useAuthFetch', () => ({ useAuthFetch: () => ({ authFetch: mockAuthFetch }) }));
let mockMe;
jest.mock('../context/RolesContext', () => ({ useRoles: () => mockMe }));
jest.mock('./StudyPageComponents/FurtherLearning', () => () => null);
jest.mock('react-router', () => ({
  Link: ({ to, children, ...rest }) => <a href={to} {...rest}>{children}</a>,
}));

const question = (id) => ({
  id,
  topic_id: 3,
  question_text: `Question number ${id}?`,
  correct_answer: 'yes',
  options: ['yes', 'no'],
  explanation: 'Because.',
  incorrect_explanations: [],
  key_terms: [],
  youtube_link: 'https://www.youtube.com/watch?v=abc',
  last_confidence: 0,
  last_answered_at: '1970-01-01T00:00:00Z',
});
const LIMIT_BODY = { error: 'daily_limit_reached', limit: 5, served: 5, resetsAt: '2027-01-01T00:00:00Z' };
const ON = { enabled: true, limit: 5, served: 2, unlimited: false };

let calls;
let view;
let logged;

function serve(routes) {
  const queues = Object.fromEntries(Object.entries(routes).map(([k, v]) => [k, [...v]]));
  mockAuthFetch.mockImplementation((url, options = {}) => {
    const key = `${options.method || 'GET'} ${url.replace(/^.*?(\/api\/)/, '$1')}`;
    calls.push(key);
    if (queues[key]?.length) return queues[key].shift()();
    if (key === 'GET /api/domains/with-groups') return reply(200, [{ id: 1, name: 'Security', groups: [{ id: 2, name: 'CompTIA' }] }]);
    if (key === 'GET /api/topics/2') return reply(200, [{ id: 3, name: 'Security+' }]);
    if (key.startsWith('POST /api/questions/')) return reply(201, { userAnswerId: 1 });
    return networkError();
  });
}

async function show({ paywall, domain = '1' }) {
  mockMe = { isAdmin: false, generationPaused: false, paywall, refresh: jest.fn() };
  localStorage.setItem('studySelectedDomain', domain);
  if (domain !== 'all') {
    localStorage.setItem('studySelectedGroup', '2');
    localStorage.setItem('studySelectedTopic', '3');
  }
  view = await render(<Study />);
  return view.container;
}

async function answerCurrent(c) {
  await click(button(c, 'Skip'));
  await click(find(c, 'input[type="radio"][value="yes"]'));
  await click(button(c, 'Submit Answer'));
}

const questionReads = () => calls.filter((key) => /^GET \/api\/questions\//.test(key));
const left = (c) => find(c, '.study-questions-left')?.textContent ?? null;

beforeEach(() => {
  calls = [];
  localStorage.clear();
  logged = jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  view.unmount();
  localStorage.clear();
  logged.mockRestore();
});

test('a 402 for the topic shows the upgrade prompt, not an error or an empty topic', async () => {
  serve({ 'GET /api/questions/3/with-goal': [() => reply(402, LIMIT_BODY)] });
  const c = await show({ paywall: { ...ON, served: 5 } });
  expect(text(c)).toContain("You have used today's 5 free questions");
  expect(text(c)).toContain(describeReset(LIMIT_BODY.resetsAt));
  expect(text(c)).toContain('$10 a month');
  expect(text(c)).toContain('$80 a year');
  expect(find(c, 'a[href="/pricing"]')).not.toBeNull();
  expect(text(c)).not.toContain('No questions yet');
  // The answer said nothing about a goal, so the page does not claim there is none.
  expect(text(c)).not.toContain('Set exam goal date');
  expect(left(c)).toBeNull();
  expect(alerts(c)).toEqual([]);
  expect(logged).not.toHaveBeenCalled();
});

test('a 402 for Study Everything shows the prompt', async () => {
  serve({ 'GET /api/questions/random': [() => reply(402, LIMIT_BODY)] });
  const c = await show({ paywall: ON, domain: 'all' });
  expect(text(c)).toContain("You have used today's 5 free questions");
});

test('a limited user is shown every question already sent before more are asked for, then the prompt', async () => {
  serve({
    'GET /api/questions/3/with-goal': [() => reply(200, { questions: [question(1), question(2)], goal: {} })],
    'GET /api/questions/3': [() => reply(402, LIMIT_BODY)],
  });
  const c = await show({ paywall: { ...ON, served: 5 } });
  expect(text(c)).toContain('Question number 1?');
  expect(left(c)).toBe('1 of 5 free questions left today');
  expect(mockMe.refresh).toHaveBeenCalled();

  await answerCurrent(c);
  expect(questionReads()).toEqual(['GET /api/questions/3/with-goal']);
  await click(button(c, 'Next Question →'));
  expect(text(c)).toContain('Question number 2?');
  expect(left(c)).toBe('0 of 5 free questions left today');

  await answerCurrent(c);
  expect(text(c)).toContain('Because.');
  await click(button(c, 'Next Question →'));
  expect(questionReads()).toEqual(['GET /api/questions/3/with-goal', 'GET /api/questions/3']);
  expect(text(c)).toContain("You have used today's 5 free questions");
  expect(logged).not.toHaveBeenCalled();
});

test('checkout can be opened from the prompt, and a failure is shown there', async () => {
  serve({
    'GET /api/questions/3/with-goal': [() => reply(402, LIMIT_BODY)],
    'POST /api/stripe/checkout': [() => reply(503, { error: 'payments_unavailable' })],
  });
  const c = await show({ paywall: ON });
  await click(find(c, '.plan-btn'));
  expect(calls).toContain('POST /api/stripe/checkout');
  expect(alerts(c)).toEqual(['Checkout did not open. Payments are not available right now. Please try again later.']);
  expect(find(c, '.plan-btn').disabled).toBe(false);
});

test.each([
  ['off', { enabled: false }],
  ['missing from the context', undefined],
  ['on for an unlimited user', { ...ON, unlimited: true }],
])('with the paywall %s there is no count, and the next question is still fetched ahead', async (_, paywall) => {
  serve({
    'GET /api/questions/3/with-goal': [() => reply(200, { questions: [question(1), question(2)], goal: {} })],
    'GET /api/questions/3': [() => reply(200, [question(8)]), () => reply(200, [question(9)])],
  });
  const c = await show({ paywall });
  expect(left(c)).toBeNull();
  await answerCurrent(c);
  expect(questionReads()).toHaveLength(3);
  await click(button(c, 'Next Question →'));
  expect(text(c)).toContain('Question number 9?');
  expect(questionReads()).toHaveLength(3);
  expect(mockMe.refresh).not.toHaveBeenCalled();
});

test('describeReset names the local day and time', () => {
  const now = new Date(2026, 11, 30, 9, 0);
  const time = (d) => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const tonight = new Date(2026, 11, 30, 18, 0);
  const tomorrow = new Date(2026, 11, 31, 8, 0);
  expect(describeReset(tonight.toISOString(), now)).toBe(`today at ${time(tonight)}, your local time`);
  expect(describeReset(tomorrow.toISOString(), now)).toBe(`tomorrow at ${time(tomorrow)}, your local time`);
  expect(describeReset(undefined, now)).toBe('at midnight UTC');
  expect(describeReset('nonsense', now)).toBe('at midnight UTC');
});
