import React from 'react';
import Study from './StudyPage';
import {
  render, settle, click, changeValue, button, find, selectHolding, text, reply, deferred, networkError,
} from '../testing/dom.testutil';

// After a domain, group or topic is added, Study reads that list again. What the page shows
// when that read fails, and when it does not.

const mockAuthFetch = jest.fn();
jest.mock('../hooks/useAuthFetch', () => ({ useAuthFetch: () => ({ authFetch: mockAuthFetch }) }));
jest.mock('../context/RolesContext', () => ({
  useRoles: () => ({ isAdmin: true, generationPaused: false }),
}));
jest.mock('react-router', () => ({
  Link: ({ to, children, ...rest }) => <a href={to} {...rest}>{children}</a>,
}));

const DOMAINS = [
  { id: 1, name: 'Security', groups: [{ id: 2, name: 'CompTIA' }] },
  { id: 5, name: 'Cloud', groups: [{ id: 6, name: 'Azure' }] },
];
const serverError = () => reply(500, { error: 'Database query error' });

let calls;
let view;
let logged;

// Answers each request from its list, one reply per call.
function serve(routes) {
  const queues = Object.fromEntries(Object.entries({
    'GET /api/domains/with-groups': [() => reply(200, DOMAINS)],
    'GET /api/topics/2': [() => reply(200, [{ id: 3, name: 'Security+' }])],
    'GET /api/questions/3/with-goal': [() => reply(200, { questions: [], goal: {} })],
    ...routes,
  }).map(([k, v]) => [k, [...v]]));
  mockAuthFetch.mockImplementation((url, options = {}) => {
    const key = `${options.method || 'GET'} ${url.replace(/^.*?(\/api\/)/, '$1')}`;
    calls.push(key);
    return queues[key]?.length ? queues[key].shift()() : networkError();
  });
}

async function show() {
  localStorage.setItem('studySelectedDomain', '1');
  localStorage.setItem('studySelectedGroup', '2');
  localStorage.setItem('studySelectedTopic', '3');
  view = await render(<Study />);
  return view.container;
}

async function add(c, placeholder, name) {
  const input = find(c, `input[placeholder="${placeholder}"]`);
  await changeValue(input, name);
  await click(button(input.parentElement, 'Add'));
}

const options = (select) => [...select.options].map((o) => o.textContent).slice(1);
const alerted = () => window.alert.mock.calls.map(([message]) => message);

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

test('a domain list that cannot be read again stays as it was and says so; one that can shows the new domain', async () => {
  serve({
    'POST /api/domains': [() => reply(200, { newDomain: { name: 'Data' } }), () => reply(200, { newDomain: { name: 'Linux' } })],
    'GET /api/domains': [serverError, () => reply(200, [...DOMAINS, { id: 8, name: 'Data' }, { id: 9, name: 'Linux' }])],
  });
  const c = await show();
  const domains = () => options(selectHolding(c, 'all'));
  await add(c, 'Domain name…', 'Data');
  expect(alerted()).toEqual([
    'Domain added: Data',
    'The domain list was not refreshed. Reload the page to see the new domain.',
  ]);
  expect(domains()).toEqual(['✦ Study Everything', 'Security', 'Cloud']);

  await add(c, 'Domain name…', 'Linux');
  expect(alerted().slice(2)).toEqual(['Domain added: Linux']);
  expect(domains()).toEqual(['✦ Study Everything', 'Security', 'Cloud', 'Data', 'Linux']);
});

test('a group list that cannot be read again stays as it was and says so; one that can shows the new group', async () => {
  serve({
    'POST /api/groups': [() => reply(200, { newGroup: { name: 'ISC2' } }), () => reply(200, { newGroup: { name: 'GIAC' } })],
    'GET /api/groups/1': [serverError, () => reply(200, [{ id: 2, name: 'CompTIA' }, { id: 8, name: 'ISC2' }, { id: 9, name: 'GIAC' }])],
  });
  const c = await show();
  const groups = () => options(selectHolding(c, '2'));
  await add(c, 'Group name…', 'ISC2');
  expect(alerted()).toEqual([
    'Group added: ISC2',
    'The group list was not refreshed. Reload the page to see the new group.',
  ]);
  expect(groups()).toEqual(['CompTIA']);

  await add(c, 'Group name…', 'GIAC');
  expect(alerted().slice(2)).toEqual(['Group added: GIAC']);
  expect(groups()).toEqual(['CompTIA', 'ISC2', 'GIAC']);
});

const TOPIC_LIST_NOT_REFRESHED = 'The topic list was not refreshed. Reload the page to see the new topic.';

test.each([
  ['cannot be read again stays as it was and says so', serverError, ['Security+'], [TOPIC_LIST_NOT_REFRESHED]],
  ['can be read again shows the new topic', () => reply(200, [{ id: 3, name: 'Security+' }, { id: 7, name: 'CySA+' }]), ['Security+', 'CySA+'], []],
])('after Create Anyway, a topic list that %s', async (_, refresh, topics, messages) => {
  serve({
    'POST /api/topics/chatgpt': [
      () => reply(409, { warning: 'similar_topics', topics: [{ id: 3, name: 'Security+', domain_name: 'Security', group_name: 'CompTIA' }] }),
      () => reply(200, { newTopic: { id: 7, name: 'CySA+' } }),
    ],
    'GET /api/topics/2': [() => reply(200, [{ id: 3, name: 'Security+' }]), refresh],
  });
  const c = await show();
  await add(c, 'Topic name…', 'CySA+');
  await click(button(c, 'Create Anyway'));

  expect(calls.filter((key) => key === 'GET /api/topics/2')).toHaveLength(2);
  expect(alerted()).toEqual(messages);
  expect(options(selectHolding(c, '3'))).toEqual(topics);
  expect(text(c)).toContain('Add Topic');
});

test.each([
  ['cannot be read again stays as it was and says so', serverError, ['AZ-900'], [TOPIC_LIST_NOT_REFRESHED]],
  ['can be read again shows the new topic', () => reply(200, [{ id: 10, name: 'AZ-900' }, { id: 11, name: 'AZ-104' }]), ['AZ-900', 'AZ-104'], []],
])('after Move to the suggested group, a topic list that %s', async (_, refresh, topics, messages) => {
  const made = deferred();
  serve({
    'POST /api/topics/chatgpt': [
      () => reply(409, {
        warning: 'wrong_group', suggestedDomainId: 5, suggestedDomainName: 'Cloud', suggestedGroupId: 6, suggestedGroupName: 'Azure',
      }),
      () => made.promise,
    ],
    // Read once when the page moves to the group, and again once the topic is made.
    'GET /api/topics/6': [() => reply(200, [{ id: 10, name: 'AZ-900' }]), refresh],
  });
  const c = await show();
  await add(c, 'Topic name…', 'AZ-104');
  await click(button(c, 'Move to Azure'));
  expect(options(selectHolding(c, '10'))).toEqual(['AZ-900']);

  made.resolve(await reply(200, { newTopic: { id: 11, name: 'AZ-104' } }));
  await settle();
  expect(calls.filter((key) => key === 'GET /api/topics/6')).toHaveLength(2);
  expect(alerted()).toEqual(messages);
  expect(options(selectHolding(c, '10'))).toEqual(topics);
  expect(text(c)).toContain('Add Topic');
});

const WRONG_PLACE = 'Topic may be in the wrong place';

test.each([
  ['a success', () => reply(200, { newTopic: { id: 7, name: 'CySA+' } }), ['Security+', 'CySA+'], []],
  ['a refusal', () => reply(503, { error: 'New topics are paused.' }), ['Security+'], ['Error: New topics are paused.']],
])('Add here anyway, answered with %s, closes the dialog', async (_, answer, topics, messages) => {
  serve({
    'POST /api/topics/chatgpt': [
      () => reply(409, {
        warning: 'wrong_group', suggestedDomainId: 5, suggestedDomainName: 'Cloud', suggestedGroupId: 6, suggestedGroupName: 'Azure',
      }),
      answer,
    ],
    'GET /api/topics/2': [
      () => reply(200, [{ id: 3, name: 'Security+' }]),
      () => reply(200, [{ id: 3, name: 'Security+' }, { id: 7, name: 'CySA+' }]),
    ],
  });
  const c = await show();
  await add(c, 'Topic name…', 'CySA+');
  expect(text(c)).toContain(WRONG_PLACE);
  await click(button(c, 'Add here anyway'));

  expect(text(c)).not.toContain(WRONG_PLACE);
  expect(alerted()).toEqual(messages);
  expect(options(selectHolding(c, '3'))).toEqual(topics);
});
