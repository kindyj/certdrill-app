import React from 'react';
import Study from './StudyPage';
import {
  render, settle, click, changeValue, submit, button, find, selectHolding, text, reply, deferred, networkError, timeoutError,
} from '../testing/dom.testutil';

// What Study shows when a question list arrives for a topic the learner has left, is empty,
// or does not arrive.

const mockAuthFetch = jest.fn();
jest.mock('../hooks/useAuthFetch', () => ({ useAuthFetch: () => ({ authFetch: mockAuthFetch }) }));
let mockMe;
jest.mock('../context/RolesContext', () => ({ useRoles: () => mockMe }));
jest.mock('./StudyPageComponents/FurtherLearning', () => () => null);
jest.mock('react-router', () => ({
  Link: ({ to, children, ...rest }) => <a href={to} {...rest}>{children}</a>,
}));

const question = (id, answeredAt = '1970-01-01T00:00:00Z') => ({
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
  last_answered_at: answeredAt,
});
const withGoal = (questions) => () => reply(200, { questions, goal: {} });
const LIMIT_BODY = { error: 'daily_limit_reached', limit: 5, served: 5, resetsAt: '2027-01-01T00:00:00Z' };
const ON = { enabled: true, limit: 5, served: 2, unlimited: false };
const GENERATE = '+ Generate New Question (~90s)';
const NOT_LOADED = 'The next question could not be loaded. Reload the page to try again.';
const EMPTY = 'No questions yet for this topic.';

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
    if (key === 'GET /api/topics/2') return reply(200, [{ id: 3, name: 'Security+' }, { id: 4, name: 'Network+' }]);
    if (key.startsWith('POST /api/questions/')) return reply(201, { userAnswerId: 1 });
    return networkError();
  });
}

async function show({ paywall, domain = '1', isAdmin = false } = {}) {
  mockMe = { isAdmin, generationPaused: false, paywall, refresh: jest.fn() };
  localStorage.setItem('studySelectedDomain', domain);
  if (domain !== 'all') {
    localStorage.setItem('studySelectedGroup', '2');
    localStorage.setItem('studySelectedTopic', '3');
  }
  view = await render(<Study />);
  return view.container;
}

const pickTopic = (c, id) => changeValue(selectHolding(c, '4'), id);
const pickDomain = (c, id) => changeValue(selectHolding(c, 'all'), id);

async function arrive(pending, status, body) {
  pending.resolve(await reply(status, body));
  await settle();
}

async function typeAnswer(c, answer) {
  await changeValue(find(c, '.study-answer-input'), answer);
  await submit(find(c, '.study-answer-form'));
}

async function answerCurrent(c) {
  await click(button(c, 'Skip'));
  await click(find(c, 'input[type="radio"][value="yes"]'));
  await click(button(c, 'Submit Answer'));
}

beforeEach(() => {
  calls = [];
  localStorage.clear();
  window.alert = jest.fn();
  logged = jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  view.unmount();
  localStorage.clear();
  logged.mockRestore();
});

test.each([
  ['questions', (old) => arrive(old, 200, { questions: [question(1)], goal: { goal_date: '2030-05-05' } })],
  ['a failure', (old) => arrive(old, 500, { error: 'x' })],
  ['the daily limit', (old) => arrive(old, 402, LIMIT_BODY)],
])('a first load that ends in %s after the topic changed leaves the new topic loading', async (_, finish) => {
  const old = deferred();
  const next = deferred();
  serve({
    'GET /api/questions/3/with-goal': [() => old.promise],
    'GET /api/questions/4/with-goal': [() => next.promise],
  });
  const c = await show();
  await pickTopic(c, '4');
  await finish(old);
  expect(text(c)).toContain('Loading questions…');
  expect(text(c)).not.toContain('Question number 1?');
  expect(text(c)).not.toContain('2030-05-05');

  await arrive(next, 200, { questions: [question(2)], goal: {} });
  expect(text(c)).toContain('Question number 2?');
});

test('a first load that fails after the topic changed does not make an empty new topic look failed', async () => {
  const old = deferred();
  serve({
    'GET /api/questions/3/with-goal': [() => old.promise],
    'GET /api/questions/4/with-goal': [withGoal([])],
  });
  const c = await show();
  await pickTopic(c, '4');
  await arrive(old, 500, { error: 'x' });
  expect(text(c)).toContain(EMPTY);
  expect(text(c)).not.toContain(NOT_LOADED);
});

test('a Study Everything list that arrives after a topic was chosen is dropped', async () => {
  const old = deferred();
  serve({
    'GET /api/questions/random': [() => old.promise],
    'GET /api/questions/4/with-goal': [withGoal([question(2)])],
  });
  const c = await show({ domain: 'all' });
  await pickDomain(c, '1');
  await changeValue(selectHolding(c, '2'), '2');
  await pickTopic(c, '4');
  await arrive(old, 200, [question(1)]);
  expect(text(c)).toContain('Question number 2?');
  expect(text(c)).not.toContain('Question number 1?');
});

test('a question fetched ahead for a topic since left is not used by Next Question', async () => {
  const ahead = deferred();
  serve({
    'GET /api/questions/3/with-goal': [withGoal([question(1)])],
    'GET /api/questions/3': [() => ahead.promise],
    'GET /api/questions/4/with-goal': [withGoal([question(2)])],
    'GET /api/questions/4': [networkError, () => reply(200, [question(4)])],
  });
  const c = await show();
  await click(button(c, 'Skip'));
  await pickTopic(c, '4');
  await answerCurrent(c);
  await arrive(ahead, 200, [question(3)]);
  await click(button(c, 'Next Question →'));
  expect(text(c)).not.toContain('Question number 3?');
  expect(text(c)).toContain('Question number 4?');
});

test('a Generate that finishes after the topic changed does not ask for the old list', async () => {
  const made = deferred();
  serve({
    'GET /api/questions/3/with-goal': [withGoal([])],
    'GET /api/questions/chatgpt/generate/3': [() => made.promise],
    'GET /api/questions/4/with-goal': [withGoal([question(2)])],
  });
  const c = await show();
  await click(button(c, GENERATE));
  await pickTopic(c, '4');
  await arrive(made, 200, { success: true });
  expect(calls).not.toContain('GET /api/questions/3');
  expect(text(c)).toContain('Question number 2?');
});

test.each([
  ['list', 200, [question(1)]],
  ['daily limit', 402, LIMIT_BODY],
])('the %s from a reload after Generate is dropped once the topic changed', async (_, status, body) => {
  const reload = deferred();
  serve({
    'GET /api/questions/3/with-goal': [withGoal([])],
    'GET /api/questions/chatgpt/generate/3': [() => reply(200, { success: true })],
    'GET /api/questions/3': [() => reload.promise],
    'GET /api/questions/4/with-goal': [withGoal([question(2)])],
  });
  const c = await show();
  await click(button(c, GENERATE));
  await pickTopic(c, '4');
  await arrive(reload, status, body);
  expect(text(c)).toContain('Question number 2?');
  expect(text(c)).not.toContain('Question number 1?');
});

test('the card stays while the same topic is reloaded after Generate', async () => {
  const reload = deferred();
  serve({
    'GET /api/questions/3/with-goal': [withGoal([question(1, '2020-01-01T00:00:00Z')])],
    'GET /api/questions/chatgpt/generate/3': [() => reply(200, { success: true })],
    'GET /api/questions/3': [() => reload.promise],
  });
  const c = await show();
  await click(button(c, GENERATE));
  expect(text(c)).toContain('Question number 1?');
  await arrive(reload, 200, [question(5)]);
  expect(text(c)).toContain('Question number 5?');
});

test.each([['without', undefined], ['with', ON]])('a topic with no questions replaces the card, %s a daily limit', async (_, paywall) => {
  serve({
    'GET /api/questions/3/with-goal': [withGoal([question(1)])],
    'GET /api/questions/4/with-goal': [withGoal([])],
  });
  const c = await show({ paywall });
  expect(text(c)).toContain('Question number 1?');
  await pickTopic(c, '4');
  expect(text(c)).not.toContain('Question number 1?');
  expect(text(c)).toContain(EMPTY);
  expect(button(c, GENERATE)).not.toBeNull();
});

test('leaving a topic that is still loading for no topic ends the loading state', async () => {
  serve({ 'GET /api/questions/3/with-goal': [() => deferred().promise] });
  const c = await show();
  await changeValue(selectHolding(c, '2'), '');
  expect(text(c)).not.toContain('Loading questions…');
  expect(text(c)).toContain('Select a domain, group, and topic');
});

const serverError = () => reply(500, { error: 'Database query error' });

test.each([
  ['a 500', serverError],
  ['no response', networkError],
])('a topic whose first load gets %s says so and offers no Generate, until another topic is chosen', async (_, failure) => {
  serve({
    'GET /api/questions/3/with-goal': [failure],
    'GET /api/questions/4/with-goal': [withGoal([])],
  });
  const c = await show();
  expect(text(c)).toContain(NOT_LOADED);
  expect(text(c)).not.toContain(EMPTY);
  expect(button(c, GENERATE)).toBeNull();

  await pickTopic(c, '4');
  expect(text(c)).not.toContain(NOT_LOADED);
  expect(text(c)).toContain(EMPTY);
});

test.each([
  ['a 500', serverError],
  ['no response', networkError],
])('Study Everything whose first load gets %s says so', async (_, failure) => {
  serve({ 'GET /api/questions/random': [failure] });
  const c = await show({ domain: 'all' });
  expect(text(c)).toContain(NOT_LOADED);
  expect(text(c)).not.toContain('No questions found.');
});

test.each([
  ['a 500', () => reply(500, { error: 'Database query error' })],
  ['no response', () => networkError()],
])('a first load that ends in %s offers no goal to set', async (_, answer) => {
  serve({ 'GET /api/questions/3/with-goal': [answer] });
  const c = await show();
  expect(text(c)).not.toContain('Set exam goal date');
});

test('a topic chosen after a right answer was typed shows its own question', async () => {
  serve({
    'GET /api/questions/3/with-goal': [withGoal([question(1)])],
    'GET /api/questions/4/with-goal': [withGoal([question(2)])],
    'POST /api/compute-similarity': [() => reply(200, { similarity: 0.95 })],
  });
  const c = await show();
  await typeAnswer(c, 'yes');
  expect(text(c)).toContain('95% match');
  await pickTopic(c, '4');
  await settle();
  expect(text(c)).toContain('Question number 2?');
  expect(text(c)).not.toContain('% match');
});

test.each([
  ['before the new topic has loaded', async () => {}],
  ['after the new topic has loaded', async (next) => arrive(next, 200, { questions: [question(2)], goal: {} })],
])('an answer check that returns %s does not reach the new topic', async (_, before) => {
  const check = deferred();
  const next = deferred();
  serve({
    'GET /api/questions/3/with-goal': [withGoal([question(1)])],
    'GET /api/questions/4/with-goal': [() => next.promise],
    'POST /api/compute-similarity': [() => check.promise],
  });
  const c = await show();
  await typeAnswer(c, 'yes');
  await pickTopic(c, '4');
  await before(next);
  const sent = calls.length;
  await arrive(check, 200, { similarity: 0.95 });
  expect(calls.slice(sent)).toEqual([]);
  await arrive(next, 200, { questions: [question(2)], goal: {} });
  expect(text(c)).toContain('Question number 2?');
  expect(text(c)).not.toContain('Submit Answer');
});

test('YouTube links that arrive after an empty topic was chosen leave it empty', async () => {
  const links = deferred();
  serve({
    'GET /api/questions/3/with-goal': [withGoal([{ ...question(1), youtube_link: null }])],
    'GET /api/questions/4/with-goal': [withGoal([])],
    'POST /api/questions/1/fetch-youtube': [() => links.promise],
  });
  const c = await show();
  await answerCurrent(c);
  await click(button(c, 'Fetch YouTube'));
  await pickTopic(c, '4');
  await arrive(links, 200, { youtube_link: 'a', short_youtube_video: 'b' });
  expect(text(c)).toContain(EMPTY);
  expect(button(c, GENERATE)).toBeTruthy();
});

describe('a question being generated for a topic the learner has left', () => {
  const GENERATING = 'Generating question… (~90s)';
  const BATCH = '+ Generate x5 (~450s)';
  const made = () => reply(200, { success: true });

  test.each([
    ['is refused with a 429', () => reply(429, { error: 'Too many.' })],
    ['is refused with a 503', () => reply(503, { error: 'Paused.' })],
    ['fails with a 500', serverError],
    ['makes nothing', () => reply(200, { error: 'Too similar' })],
    ['gets no response', networkError],
    ['times out', timeoutError],
  ])('one that %s says nothing on the new topic', async (_, answer) => {
    const call = deferred();
    serve({
      'GET /api/questions/3/with-goal': [withGoal([])],
      'GET /api/questions/4/with-goal': [withGoal([])],
      'GET /api/questions/chatgpt/generate/3': [() => call.promise],
    });
    const c = await show();
    await click(button(c, GENERATE));
    await pickTopic(c, '4');
    call.resolve(answer());
    await settle();
    expect(window.alert).not.toHaveBeenCalled();
  });

  test('its progress stays with its own topic, and each topic has its own', async () => {
    const old = deferred();
    const next = deferred();
    serve({
      'GET /api/questions/3/with-goal': [withGoal([]), withGoal([])],
      'GET /api/questions/4/with-goal': [withGoal([]), withGoal([])],
      'GET /api/questions/chatgpt/generate/3': [() => old.promise],
      'GET /api/questions/chatgpt/generate/4': [() => next.promise],
      'GET /api/questions/4': [() => reply(200, [question(2)])],
    });
    const c = await show();
    await click(button(c, GENERATE));
    expect(text(c)).toContain(GENERATING);
    await pickTopic(c, '4');
    expect(text(c)).not.toContain(GENERATING);
    await pickTopic(c, '3');
    expect(text(c)).toContain(GENERATING);

    await pickTopic(c, '4');
    await click(button(c, GENERATE));
    await arrive(old, 200, { success: true });
    expect(text(c)).toContain(GENERATING);
    await arrive(next, 200, { success: true });
    expect(text(c)).not.toContain(GENERATING);
    expect(text(c)).toContain('Question number 2?');
  });

  test('a batch makes no more calls, and shows neither progress nor a count on the new topic', async () => {
    const second = deferred();
    serve({
      'GET /api/questions/3/with-goal': [withGoal([]), withGoal([])],
      'GET /api/questions/4/with-goal': [withGoal([])],
      'GET /api/questions/chatgpt/generate/3': [made, () => second.promise, made, made, made],
    });
    const c = await show({ isAdmin: true });
    await click(button(c, BATCH));
    expect(text(c)).toContain('Generating questions… (1/5)');
    await pickTopic(c, '4');
    expect(text(c)).not.toContain('Generating questions…');
    expect(button(c, GENERATE).disabled).toBe(false);

    await arrive(second, 200, { success: true });
    expect(calls.filter((key) => key === 'GET /api/questions/chatgpt/generate/3')).toHaveLength(2);
    expect(window.alert).not.toHaveBeenCalled();
    await pickTopic(c, '3');
    expect(text(c)).not.toContain('Generating questions…');
    expect(button(c, BATCH)).not.toBeNull();
  });

  test('a batch on the topic shown makes all five calls and says how many it made', async () => {
    serve({
      'GET /api/questions/3/with-goal': [withGoal([])],
      'GET /api/questions/chatgpt/generate/3': [made, made, made, made, made],
      'GET /api/questions/3': [() => reply(200, [question(1)])],
    });
    const c = await show({ isAdmin: true });
    await click(button(c, BATCH));
    await settle();
    expect(window.alert).toHaveBeenCalledWith('Generated 5/5 questions');
    expect(text(c)).toContain('Question number 1?');
    expect(text(c)).not.toContain('Generating questions…');
  });
});
