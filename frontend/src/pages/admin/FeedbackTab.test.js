import React from 'react';
import FeedbackTab from './FeedbackTab';
import {
  render, settle, click, button, find, text, alerts, reply, deferred, networkError,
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
let calls;

function serve(writes = {}, items = ITEMS) {
  const queues = Object.fromEntries(Object.entries(writes).map(([k, v]) => [k, [...v]]));
  mockAuthFetch.mockImplementation((url, options = {}) => {
    const key = `${options.method || 'GET'} ${url.replace(/^.*?(\/api\/)/, '$1')}`;
    calls.push({ key, options, body: options.body ? JSON.parse(options.body) : undefined });
    if (queues[key]) return queues[key].shift()();
    if (key === 'GET /api/feedback') return reply(200, items);
    unexpected.push(key);
    return networkError();
  });
}

function sent(key) {
  return calls.filter((call) => call.key === key);
}

const JSON_BODY = { 'Content-Type': 'application/json' };

// The messages of the rows shown, top to bottom.
function rowMessages(container) {
  return [...container.querySelectorAll('tbody tr')].map((row) => find(row, '.fa-message').textContent);
}

function rowHolding(container, message) {
  return [...container.querySelectorAll('tbody tr')].find((row) => row.textContent.includes(message));
}

let view;

beforeEach(() => {
  unexpected = [];
  calls = [];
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
  expect(alerts(c)).toEqual([]);
  await click(button(c, 'Replace Video'));

  expect(sent('POST /api/admin/blacklist-video')[0].body).toEqual({ questionId: 7, videoType: 'top', feedbackId: 11 });
  expect(sent('POST /api/admin/blacklist-video')[0].options.headers).toEqual(JSON_BODY);
  expect(alerts(c)).toEqual(['The video was not replaced. Please try again.']);
  expect(find(c, '[role="alert"]').className).toBe('fa-error');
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

  expect(sent('PATCH /api/feedback/11')[0].body).toEqual({ status: 'addressed' });
  expect(sent('PATCH /api/feedback/11')[0].options.headers).toEqual(JSON_BODY);
  expect(alerts(c)).toEqual(['The status was not saved. Please try again.']);
  expect(text(c)).toContain('Video scored -10.');
  expect(find(c, '.fa-status').textContent).toBe('pending');
});

const THREE_ITEMS = [
  { ...ITEMS[0], id: 13, message: 'Newest report.', created_at: '2026-12-03T00:00:00Z' },
  { ...ITEMS[0], id: 12, message: 'Middle report.', created_at: '2026-12-02T00:00:00Z' },
  { ...ITEMS[0], id: 11, message: 'Oldest report.', created_at: '2026-12-01T00:00:00Z' },
];

test('a rejected status change puts the row back in its place among the others', async () => {
  serve({ 'PATCH /api/feedback/12': [() => reply(500, {})] }, THREE_ITEMS);
  view = await render(<FeedbackTab />);
  const c = view.container;
  await click(button(rowHolding(c, 'Middle report.'), 'Addressed'));

  expect(alerts(c)).toEqual(['The status was not saved. Please try again.']);
  expect(rowMessages(c).map((m) => m.replace(/ Watch video.*$/, ''))).toEqual(['Newest report.', 'Middle report.', 'Oldest report.']);
});

test('a rejected change back to pending leaves the row as it was, and only once', async () => {
  serve({ 'PATCH /api/feedback/11': [() => reply(500, {})] }, [{ ...ITEMS[0], status: 'addressed' }]);
  view = await render(<FeedbackTab />);
  const c = view.container;
  await click(button(c, 'Addressed'));

  expect(sent('PATCH /api/feedback/11')[0].body).toEqual({ status: 'pending' });
  expect(alerts(c)).toEqual(['The status was not saved. Please try again.']);
  expect(rowMessages(c)).toHaveLength(1);
  expect(find(c, '.fa-status').textContent).toBe('addressed');
});

test('one replacement finishing leaves another still in progress, and a replaced row is the only one removed', async () => {
  const slow = deferred();
  serve({ 'POST /api/admin/blacklist-video': [() => slow.promise, () => reply(500, {})] }, THREE_ITEMS);
  view = await render(<FeedbackTab />);
  const c = view.container;
  await click(button(rowHolding(c, 'Newest report.'), 'Replace Video'));
  await click(button(rowHolding(c, 'Oldest report.'), 'Replace Video'));

  expect(alerts(c)).toEqual(['The video was not replaced. Please try again.']);
  expect(button(rowHolding(c, 'Oldest report.'), 'Replace Video').disabled).toBe(false);
  expect(button(rowHolding(c, 'Newest report.'), 'Replacing…').disabled).toBe(true);

  slow.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true }) });
  await settle();
  expect(rowMessages(c).map((m) => m.replace(/ Watch video.*$/, ''))).toEqual(['Middle report.', 'Oldest report.']);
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

test('feedback the server fails to send shows the load error, not an empty page', async () => {
  serve({ 'GET /api/feedback': [() => reply(500, { error: 'Database query error' })] });
  view = await render(<FeedbackTab />);
  const c = view.container;

  expect(find(c, '.fa-error').textContent).toBe('Failed to load feedback.');
  expect(find(c, '.fa-loading')).toBeNull();
  expect(text(c)).not.toContain('No feedback submitted yet.');
  expect(find(c, 'table')).toBeNull();
});

test('a video replacement that gets no response keeps the row and says so', async () => {
  serve({ 'POST /api/admin/blacklist-video': [() => networkError()] });
  view = await render(<FeedbackTab />);
  const c = view.container;
  await click(button(c, 'Replace Video'));
  expect(alerts(c)).toEqual(['The video was not replaced. Please try again.']);
  expect(text(c)).toContain('Video scored -10.');
});

test('a status change that gets no response is put back and says so', async () => {
  serve({ 'PATCH /api/feedback/11': [() => networkError()] });
  view = await render(<FeedbackTab />);
  const c = view.container;
  await click(button(c, 'Addressed'));
  expect(alerts(c)).toEqual(['The status was not saved. Please try again.']);
  expect(find(c, '.fa-status').textContent).toBe('pending');
});
