import React from 'react';
import TopicDuplicatesModal from './TopicDuplicatesModal';
import { render, text, reply } from '../../testing/dom.testutil';

const mockAuthFetch = jest.fn();
jest.mock('../../hooks/useAuthFetch', () => ({
  useAuthFetch: () => ({ authFetch: mockAuthFetch }),
}));

let answer;
let view;

beforeEach(() => {
  mockAuthFetch.mockReset();
  mockAuthFetch.mockImplementation((url) => (
    url.endsWith('/api/admin/topics/duplicates') ? answer() : Promise.reject(new Error(`unexpected ${url}`))
  ));
});

afterEach(() => view.unmount());

const NONE_FOUND = 'No similar topic pairs found';
const show = () => render(<TopicDuplicatesModal onClose={() => {}} onMerge={() => {}} />);

test('a scan the server fails shows the load error, not "none found"', async () => {
  answer = () => reply(500, { error: 'Failed to find duplicates.' });
  view = await show();
  expect(text(view.container)).toContain('Failed to load: the server answered 500.');
  expect(text(view.container)).not.toContain(NONE_FOUND);
  expect(text(view.container)).not.toContain('Scanning for similar topics…');
});

test('pairs that load are listed, and none says so', async () => {
  answer = () => reply(200, [{
    topicA: { id: 1, name: 'Networking', domain_name: 'IT', group_name: 'Basics' },
    topicB: { id: 2, name: 'Networks', domain_name: 'IT', group_name: 'Basics' },
    similarity: 0.91,
  }]);
  view = await show();
  expect(text(view.container)).toContain('91% similar');
  expect(text(view.container)).not.toContain(NONE_FOUND);
  view.unmount();

  answer = () => reply(200, []);
  view = await show();
  expect(text(view.container)).toContain(NONE_FOUND);
});
