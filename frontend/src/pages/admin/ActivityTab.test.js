import React from 'react';
import ActivityTab from './ActivityTab';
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
    url.endsWith('/api/admin/activity') ? answer() : Promise.reject(new Error(`unexpected ${url}`))
  ));
});

afterEach(() => view.unmount());

test('activity the server fails to send shows the load error', async () => {
  answer = () => reply(500, { error: 'Failed to fetch activity.' });
  view = await render(<ActivityTab />);
  expect(text(view.container)).toBe('Failed to load activity.');
  expect(find(view.container, '.costs-error')).not.toBeNull();
});

test('activity that loads is listed, and none says so', async () => {
  answer = () => reply(200, [{
    id: 4, display_name: 'Pat Example', topic_name: 'Networking', question_text: 'Which port does HTTPS use?', created_at: '2026-12-01T00:00:00Z',
  }]);
  view = await render(<ActivityTab />);
  expect(view.container.querySelectorAll('tbody tr')).toHaveLength(1);
  expect(text(view.container)).toContain('Pat Example');
  view.unmount();

  answer = () => reply(200, []);
  view = await render(<ActivityTab />);
  expect(text(view.container)).toBe('No user activity yet.');
});
