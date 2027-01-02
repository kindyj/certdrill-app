import React from 'react';
import Study from './StudyPage';
import {
  render, settle, click, submit, changeValue, button, find, selectHolding, text, alerts, reply, deferred, networkError,
} from '../testing/dom.testutil';

const mockAuthFetch = jest.fn();
jest.mock('../hooks/useAuthFetch', () => ({
  useAuthFetch: () => ({ authFetch: mockAuthFetch }),
}));
let mockGenerationPaused = false;
jest.mock('../context/RolesContext', () => ({
  useRoles: () => ({ isAdmin: false, generationPaused: mockGenerationPaused }),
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

let calls;

function serve(writes = {}, reads = {}) {
  const queues = Object.fromEntries(Object.entries(writes).map(([k, v]) => [k, [...v]]));
  mockAuthFetch.mockImplementation((url, options = {}) => {
    const key = `${options.method || 'GET'} ${url.replace(/^.*?(\/api\/)/, '$1')}`;
    calls.push({ key, options, body: options.body ? JSON.parse(options.body) : undefined });
    if (queues[key]) return queues[key].shift()();
    if (reads[key]) return reads[key]();
    if (READS[key]) return READS[key]();
    unexpected.push(key);
    return networkError();
  });
}


function sent(key) {
  return calls.filter((call) => call.key === key);
}

const JSON_BODY = { 'Content-Type': 'application/json' };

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
  calls = [];
  mockGenerationPaused = false;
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
  expect(alerts(c)).toEqual([]);

  await click(button(c, 'Reset'));
  expect(alerts(c)).toEqual(['The goal was not reset. Please try again.']);
  expect(find(c, '.study-goal-card [role="alert"]').className).toBe('study-save-error');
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
  // The date form closes, and the new date is the one that was sent.
  expect(button(c, 'Save')).toBeNull();
  expect(button(c, 'Extend')).not.toBeNull();
  const saves = sent('PATCH /api/goal/3');
  expect(saves).toHaveLength(2);
  expect(saves[1].body).toEqual({ goal_date: '2027-04-01' });
  expect(saves[1].options.headers).toEqual(JSON_BODY);
});

test('the old goal message goes while the new date is retried', async () => {
  const retry = deferred();
  serve({ 'PATCH /api/goal/3': [() => reply(500, {}), () => retry.promise] });
  const c = await show();
  await click(button(c, 'Extend'));
  await changeValue(find(c, '.study-goal-card input[type="date"]'), '2027-04-01');
  await click(button(c, 'Save'));
  expect(alerts(c)).toEqual(['The new goal date was not saved. Please try again.']);

  await click(button(c, 'Save'));
  expect(alerts(c)).toEqual([]);
  expect(text(c)).toContain('Goal: 2027-03-01');

  retry.resolve({ ok: true, status: 200, json: () => Promise.resolve({ goal_date: '2027-04-01' }) });
  await settle();
  expect(text(c)).toContain('Goal: 2027-04-01');
});

test('a reset that finishes while the date form is open closes it, so the next goal starts with it closed', async () => {
  const reset = deferred();
  serve({
    'DELETE /api/goal/3': [() => reset.promise],
    'POST /api/addGoal': [() => reply(200, { ok: true })],
  });
  const c = await show();
  await click(button(c, 'Reset'));
  await click(button(c, 'Extend'));
  expect(button(c, 'Save')).not.toBeNull();

  reset.resolve({ ok: true, status: 200, json: () => Promise.resolve({ message: 'Goal deleted successfully.' }) });
  await settle();
  expect(text(c)).toContain('Set exam goal date');

  await submit(find(c, '.study-add-goal form'));
  expect(text(c)).toContain('Goal: ');
  expect(button(c, 'Extend')).not.toBeNull();
  expect(button(c, 'Save')).toBeNull();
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

test('a reset that finishes while a new date is still saving clears the start date too, so the late date shows no pace', async () => {
  const question = {
    id: 7,
    topic_id: 3,
    question_text: 'Which port does HTTPS use by default?',
    correct_answer: '443',
    options: ['443', '80'],
    last_confidence: 1,
    last_answered_at: '1970-01-01T00:00:00Z',
  };
  const reset = deferred();
  const save = deferred();
  serve(
    { 'DELETE /api/goal/3': [() => reset.promise], 'PATCH /api/goal/3': [() => save.promise] },
    { 'GET /api/questions/3/with-goal': () => reply(200, { questions: [question], goal: GOAL }) },
  );
  const c = await show();
  expect(find(c, '.study-pace-heading')).not.toBeNull();

  await click(button(c, 'Reset'));
  await click(button(c, 'Extend'));
  await changeValue(find(c, '.study-goal-card input[type="date"]'), '2027-04-01');
  await click(button(c, 'Save'));

  reset.resolve({ ok: true, status: 200, json: () => Promise.resolve({ message: 'Goal deleted successfully.' }) });
  await settle();
  expect(text(c)).toContain('Set exam goal date');

  save.resolve({ ok: true, status: 200, json: () => Promise.resolve({ goal_date: '2027-04-01' }) });
  await settle();
  expect(text(c)).toContain('Goal: 2027-04-01');
  expect(find(c, '.study-pace-heading')).toBeNull();
});

test('a goal reset that gets no response keeps the goal and says so', async () => {
  serve({ 'DELETE /api/goal/3': [() => networkError()] });
  const c = await show();
  await click(button(c, 'Reset'));
  expect(alerts(c)).toEqual(['The goal was not reset. Please try again.']);
  expect(text(c)).toContain('Goal: 2027-03-01');
});

const topicInput = (c) => find(c, 'input[placeholder="Topic name\u2026"]');

test('the Add Topic form is shown while generation runs', async () => {
  serve();
  const c = await show();
  expect(topicInput(c)).not.toBeNull();
  expect(button(c, 'Add')).not.toBeNull();
});

test('the Add Topic form is hidden while generation is paused', async () => {
  mockGenerationPaused = true;
  serve();
  const c = await show();
  expect(topicInput(c)).toBeNull();
  expect(button(c, 'Add')).toBeNull();
  expect(text(c)).not.toContain('Add Topic');
});

test('a topic refused because of a pause shows the sentence from the server', async () => {
  const alert = jest.spyOn(window, 'alert').mockImplementation(() => {});
  serve({
    'POST /api/topics/chatgpt': [
      () => reply(503, { error: 'Adding new topics is paused right now.', code: 'generation_paused' }),
    ],
  });
  const c = await show();
  await changeValue(topicInput(c), 'Kubernetes');
  await click(button(c, 'Add'));
  expect(alert.mock.calls).toEqual([['Error: Adding new topics is paused right now.']]);
  alert.mockRestore();
});
