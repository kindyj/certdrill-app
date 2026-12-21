import React from 'react';
import FeedbackTab from './FeedbackTab';
import {
  render, click, button, find, text, reply, networkError,
} from '../../testing/dom.testutil';

const mockAuthFetch = jest.fn();
jest.mock('../../hooks/useAuthFetch', () => ({
  useAuthFetch: () => ({ authFetch: mockAuthFetch }),
}));

const ITEMS = [
  {
    id: 11,
    type: 'video_rating',
    status: 'pending',
    message: 'Video scored -10.',
    metadata: { questionId: 7, videoType: 'top', videoUrl: 'https://www.youtube.com/watch?v=abc' },
    created_at: '2026-12-02T00:00:00Z',
  },
];

let unexpected;

function serve(writes = {}) {
  const queues = Object.fromEntries(Object.entries(writes).map(([k, v]) => [k, [...v]]));
  mockAuthFetch.mockImplementation((url, options = {}) => {
    const key = `${options.method || 'GET'} ${url.replace(/^.*?(\/api\/)/, '$1')}`;
    if (queues[key]) return queues[key].shift()();
    if (key === 'GET /api/feedback') return reply(200, ITEMS);
    unexpected.push(key);
    return networkError();
  });
}

let view;

beforeEach(() => {
  unexpected = [];
  mockAuthFetch.mockReset();
});

afterEach(() => {
  view.unmount();
  expect(unexpected).toEqual([]);
});

test('a video replacement the server rejects keeps the row and says so; the retry can succeed', async () => {
  serve({
    'POST /api/admin/blacklist-video': [
      () => reply(500, { error: 'Failed to blacklist and replace video.' }),
      () => reply(200, { ok: true, newVideoUrl: 'https://www.youtube.com/watch?v=def' }),
    ],
  });
  view = await render(<FeedbackTab />);
  const c = view.container;
  await click(button(c, 'Replace Video'));

  expect(text(c)).toContain('The video was not replaced. Please try again.');
  expect(text(c)).toContain('Video scored -10.');
  expect(button(c, 'Replace Video').disabled).toBe(false);

  await click(button(c, 'Replace Video'));
  expect(text(c)).not.toContain('Video scored -10.');
  expect(text(c)).not.toContain('was not replaced');
});

test('a status change the server rejects is put back and says so', async () => {
  serve({ 'PATCH /api/feedback/11': [() => reply(500, { error: 'Database query error' })] });
  view = await render(<FeedbackTab />);
  const c = view.container;
  await click(button(c, 'Addressed'));

  expect(text(c)).toContain('The status was not saved. Please try again.');
  expect(text(c)).toContain('Video scored -10.');
  expect(find(c, '.fa-status').textContent).toBe('pending');
});

test('a status change that saves after a failed one clears the old message', async () => {
  serve({
    'PATCH /api/feedback/11': [
      () => reply(500, { error: 'Database query error' }),
      () => reply(200, { ...ITEMS[0], status: 'addressed' }),
    ],
  });
  view = await render(<FeedbackTab />);
  const c = view.container;
  await click(button(c, 'Addressed'));
  expect(text(c)).toContain('The status was not saved.');

  await click(button(c, 'Addressed'));
  expect(text(c)).not.toContain('Video scored -10.');
  expect(text(c)).not.toContain('The status was not saved.');
});
