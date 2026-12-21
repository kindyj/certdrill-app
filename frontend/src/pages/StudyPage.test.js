import React from 'react';
import Study from './StudyPage';
import {
  render, settle, click, changeValue, button, find, selectHolding, text, reply, deferred, networkError,
} from '../testing/dom.testutil';

const mockAuthFetch = jest.fn();
jest.mock('../hooks/useAuthFetch', () => ({
  useAuthFetch: () => ({ authFetch: mockAuthFetch }),
}));
jest.mock('../context/RolesContext', () => ({
  useRoles: () => ({ isAdmin: false, generationPaused: false }),
}));
jest.mock('react-router', () => ({
  Link: ({ to, children, ...rest }) => <a href={to} {...rest}>{children}</a>,
}));

const GOAL = { goal_date: '2027-03-01T00:00:00.000Z', start_date: '2026-12-01T00:00:00.000Z' };

const READS = {
  'GET /api/domains/with-groups': () => reply(200, [{ id: 1, name: 'Security', groups: [{ id: 2, name: 'CompTIA' }] }]),
  'GET /api/topics/2': () => reply(200, [{ id: 3, name: 'Security+' }, { id: 4, name: 'Network+' }]),
  'GET /api/questions/3/with-goal': () => reply(200, { questions: [], goal: GOAL }),
  'GET /api/questions/4/with-goal': () => reply(200, { questions: [], goal: GOAL }),
};

let unexpected;

function serve(writes = {}) {
  const queues = Object.fromEntries(Object.entries(writes).map(([k, v]) => [k, [...v]]));
  mockAuthFetch.mockImplementation((url, options = {}) => {
    const key = `${options.method || 'GET'} ${url.replace(/^.*?(\/api\/)/, '$1')}`;
    if (queues[key]) return queues[key].shift()();
    if (READS[key]) return READS[key]();
    unexpected.push(key);
    return networkError();
  });
}

let view;

// Opens the Study page on topic 3, the way a returning learner lands on it.
async function show() {
  localStorage.setItem('studySelectedDomain', '1');
  localStorage.setItem('studySelectedGroup', '2');
  localStorage.setItem('studySelectedTopic', '3');
  view = await render(<Study />);
  return view.container;
}

beforeEach(() => {
  unexpected = [];
  mockAuthFetch.mockReset();
  localStorage.clear();
});

afterEach(() => {
  view.unmount();
  localStorage.clear();
  expect(unexpected).toEqual([]);
});

test('a goal reset the server rejects keeps the goal and says so; the retry can succeed', async () => {
  serve({
    'DELETE /api/goal/3': [
      () => reply(500, { error: 'Database query error' }),
      () => reply(200, { message: 'Goal deleted successfully.' }),
    ],
  });
  const c = await show();
  expect(text(c)).toContain('Goal: 2027-03-01');

  await click(button(c, 'Reset'));
  expect(text(c)).toContain('The goal was not reset. Please try again.');
  expect(text(c)).toContain('Goal: 2027-03-01');

  await click(button(c, 'Reset'));
  expect(text(c)).not.toContain('Goal: 2027-03-01');
  expect(text(c)).not.toContain('was not reset');
  expect(text(c)).toContain('Set exam goal date');
});

test('the old goal message goes while the reset is retried', async () => {
  const retry = deferred();
  serve({ 'DELETE /api/goal/3': [() => reply(500, {}), () => retry.promise] });
  const c = await show();
  await click(button(c, 'Reset'));
  expect(text(c)).toContain('The goal was not reset.');

  await click(button(c, 'Reset'));
  expect(text(c)).toContain('Goal: 2027-03-01');
  expect(text(c)).not.toContain('The goal was not reset.');

  retry.resolve({ ok: true, status: 200, json: () => Promise.resolve({ message: 'Goal deleted successfully.' }) });
  await settle();
  expect(text(c)).toContain('Set exam goal date');
});

test('a new goal date the server rejects is not shown and says so; the retry can succeed', async () => {
  serve({
    'PATCH /api/goal/3': [
      () => networkError(),
      () => reply(200, { goal_date: '2027-04-01' }),
    ],
  });
  const c = await show();
  await click(button(c, 'Extend'));
  await changeValue(find(c, '.study-goal-card input[type="date"]'), '2027-04-01');
  await click(button(c, 'Save'));

  expect(text(c)).toContain('The new goal date was not saved. Please try again.');
  expect(text(c)).toContain('Goal: 2027-03-01');
  expect(button(c, 'Save')).not.toBeNull();

  await click(button(c, 'Save'));
  expect(text(c)).toContain('Goal: 2027-04-01');
  expect(text(c)).not.toContain('was not saved');
});

test('the message goes when another topic is chosen', async () => {
  serve({ 'DELETE /api/goal/3': [() => reply(500, {})] });
  const c = await show();
  await click(button(c, 'Reset'));
  expect(text(c)).toContain('The goal was not reset.');

  await changeValue(selectHolding(c, '4'), '4');
  expect(text(c)).toContain('Goal: 2027-03-01');
  expect(text(c)).not.toContain('The goal was not reset.');
});
