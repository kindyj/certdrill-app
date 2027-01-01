import React from 'react';
import QuestionsTab from './QuestionsTab';
import { render, click, button, find, text, reply } from '../../testing/dom.testutil';

const mockAuthFetch = jest.fn();
jest.mock('../../hooks/useAuthFetch', () => ({
  useAuthFetch: () => ({ authFetch: mockAuthFetch }),
}));

const QUESTION = {
  id: 7, domain_name: 'IT', topic_name: 'Networking', question_text: 'Which port does HTTPS use?', difficulty: 2, importance: 8,
};
const good = {
  list: () => reply(200, { questions: [QUESTION], total: 1 }),
  deficit: () => reply(200, {
    totalDeficit: 88,
    rows: [{ domain_name: 'IT', group_name: 'Basics', topic_name: 'Storage', expected_exam_questions: 50, current_questions: 12, deficit: 88 }],
  }),
};

let answer;
let view;

beforeEach(() => {
  answer = { ...good };
  mockAuthFetch.mockReset();
  mockAuthFetch.mockImplementation((url) => {
    if (url.endsWith('/api/admin/questions/deficit')) return answer.deficit();
    if (url.includes('/api/admin/questions?')) return answer.list();
    return Promise.reject(new Error(`unexpected ${url}`));
  });
});

afterEach(() => view.unmount());

const errors = (container) => [...container.querySelectorAll('.costs-error')].map((el) => el.textContent);
const deficitTitle = (container) => find(container, '.costs-section-title');

test('questions the server fails to send show the load error, not "none found"; the next list that loads clears it', async () => {
  answer.list = () => reply(500, { error: 'Failed to fetch questions.' });
  view = await render(<QuestionsTab />);
  const c = view.container;
  expect(errors(c)).toEqual(['Failed to load questions.']);
  expect(text(c)).not.toContain('No questions found.');

  answer.list = good.list;
  await click(button(c, 'Missing values'));
  expect(errors(c)).toEqual([]);
  expect(text(c)).toContain('Which port does HTTPS use?');
});

test('a list that loads with nothing in it says none were found', async () => {
  answer.list = () => reply(200, { questions: [], total: 0 });
  view = await render(<QuestionsTab />);
  expect(text(view.container)).toContain('No questions found.');
  expect(errors(view.container)).toEqual([]);
});

test('a deficit report the server fails to send shows the load error; opening it again can succeed and clears it', async () => {
  answer.deficit = () => reply(500, { error: 'Failed to fetch deficit.' });
  view = await render(<QuestionsTab />);
  const c = view.container;
  await click(deficitTitle(c));
  expect(errors(c)).toEqual(['Failed to load: the server answered 500.']);
  expect(deficitTitle(c).textContent).toBe('Question Deficit');
  expect(text(c)).toContain('Which port does HTTPS use?');

  answer.deficit = good.deficit;
  await click(deficitTitle(c));
  expect(errors(c)).toEqual([]);
  expect(deficitTitle(c).textContent).toBe('Question Deficit — 88 total');
  expect(text(c)).toContain('Storage');
});
