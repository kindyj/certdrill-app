import React from 'react';
import TopicsTab from './TopicsTab';
import { render, find, text, reply } from '../../testing/dom.testutil';

const mockAuthFetch = jest.fn();
jest.mock('../../hooks/useAuthFetch', () => ({
  useAuthFetch: () => ({ authFetch: mockAuthFetch }),
}));

let answer;
let view;

beforeEach(() => {
  mockAuthFetch.mockReset();
  mockAuthFetch.mockImplementation((url) => (
    url.endsWith('/api/admin/topics') ? answer() : Promise.reject(new Error(`unexpected ${url}`))
  ));
});

afterEach(() => view.unmount());

test('topics the server fails to send show the load error', async () => {
  answer = () => reply(500, { error: 'Failed to fetch topics.' });
  view = await render(<TopicsTab />);
  expect(text(view.container)).toBe('Failed to load topics.');
  expect(find(view.container, '.costs-error')).not.toBeNull();
});

test('topics that load are listed', async () => {
  answer = () => reply(200, [{
    id: 3, name: 'Networking', domain_name: 'IT', group_name: 'Basics', expected_exam_questions: 50, question_count: 12,
  }]);
  view = await render(<TopicsTab />);
  expect(text(view.container)).toContain('Topics (1)');
  expect(view.container.querySelectorAll('tbody tr')).toHaveLength(1);
  expect(find(view.container, '.costs-error')).toBeNull();
});
