import React from 'react';
import FurtherLearning from './FurtherLearning';
import {
  render, click, button, find, text, reply, networkError,
} from '../../testing/dom.testutil';

const mockAuthFetch = jest.fn();
jest.mock('../../hooks/useAuthFetch', () => ({
  useAuthFetch: () => ({ authFetch: mockAuthFetch }),
}));
jest.mock('../../context/RolesContext', () => ({
  useRoles: () => ({ isAdmin: false }),
}));

const QUESTION = {
  id: 7,
  correct_answer: '443',
  youtube_link: 'https://www.youtube.com/watch?v=abc',
  short_youtube_video: null,
  docs_url: 'https://example.com/docs',
  lab_guide: null,
  lab_guide_viable: true,
};

const READS = {
  'GET /api/video-ratings/7': () => reply(200, { short: { score: 0, userVote: null }, top: { score: 0, userVote: null } }),
  'GET /api/comments/7': () => reply(200, {
    comments: [{ id: 5, user_id: 1, body: 'Port 443 is also used by QUIC.', created_at: '2026-12-01T00:00:00Z' }],
    viewer_user_id: 1,
  }),
  'GET /api/resource-completions/7': () => reply(200, { completions: [] }),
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

async function show() {
  view = await render(<FurtherLearning Question={QUESTION} selectedTopic="3" />);
  return view.container;
}

beforeEach(() => {
  unexpected = [];
  mockAuthFetch.mockReset();
  window.alert = jest.fn();
});

afterEach(() => {
  view.unmount();
  expect(unexpected).toEqual([]);
});

test('a vote the server rejects is taken back and the user is told; the retry can succeed', async () => {
  serve({
    'POST /api/video-ratings': [
      () => reply(500, { error: 'Database query error' }),
      () => reply(200, { vote: 1, score: 1 }),
    ],
  });
  const c = await show();
  await click(button(c, '👍'));

  expect(window.alert).toHaveBeenCalledWith('Your vote was not saved. Please try again.');
  expect(find(c, '.further-vote-score').textContent).toBe('0');
  expect(button(c, '👍').className).not.toContain('active');

  await click(button(c, '👍'));
  expect(find(c, '.further-vote-score').textContent).toBe('+1');
  expect(button(c, '👍').className).toContain('active');
});

test('a comment delete the server rejects leaves the comment and tells the user', async () => {
  serve({
    'DELETE /api/comments/5': [
      () => reply(403, { error: 'Not authorized to delete this comment.' }),
      () => reply(200, { success: true }),
    ],
  });
  const c = await show();
  await click(button(c, 'Delete'));

  expect(window.alert).toHaveBeenCalledWith('The comment was not deleted. Please try again.');
  expect(text(c)).toContain('Port 443 is also used by QUIC.');

  await click(button(c, 'Delete'));
  expect(text(c)).not.toContain('Port 443 is also used by QUIC.');
});

test('a lab guide request the server rejects tells the user and offers the button again', async () => {
  serve({
    'POST /api/labguides/chatgpt': [
      () => reply(429, { error: "You've reached your daily limit of 10. Try again tomorrow." }),
      () => reply(200, { message: 'Lab guide added successfully', data: '<p>Step 1: open a terminal.</p>' }),
    ],
  });
  const c = await show();
  await click(button(c, '+ Generate Lab Guide (~60s)'));

  expect(window.alert).toHaveBeenCalledWith("The lab guide was not generated. You've reached your daily limit of 10. Try again tomorrow.");
  expect(button(c, '+ Generate Lab Guide (~60s)')).not.toBeNull();

  await click(button(c, '+ Generate Lab Guide (~60s)'));
  expect(text(c)).toContain('Step 1: open a terminal.');
});

test('a lab guide request answered with an error page that is not JSON tells the user and offers the button again', async () => {
  serve({ 'POST /api/labguides/chatgpt': [() => reply(502)] });
  const c = await show();
  await click(button(c, '+ Generate Lab Guide (~60s)'));

  expect(window.alert).toHaveBeenCalledTimes(1);
  expect(window.alert).toHaveBeenCalledWith('The lab guide was not generated. Please try again.');
  expect(button(c, '+ Generate Lab Guide (~60s)')).not.toBeNull();
});

test('a Done tick the server rejects is taken back and the user is told', async () => {
  serve({
    'POST /api/resource-completions': [
      () => reply(500, { error: 'Database query error' }),
      () => reply(200, { ok: true }),
    ],
  });
  const c = await show();
  const docsDone = () => find(c, '.further-docs input[type="checkbox"]');
  await click(docsDone());

  expect(window.alert).toHaveBeenCalledWith('Your progress was not saved. Please try again.');
  expect(docsDone().checked).toBe(false);

  await click(docsDone());
  expect(docsDone().checked).toBe(true);
});

test('an un-tick the server rejects is taken back and the user is told', async () => {
  READS['GET /api/resource-completions/7'] = () => reply(200, { completions: ['docs'] });
  try {
    serve({ 'DELETE /api/resource-completions/7/docs': [() => networkError()] });
    const c = await show();
    const docsDone = () => find(c, '.further-docs input[type="checkbox"]');
    expect(docsDone().checked).toBe(true);
    await click(docsDone());

    expect(window.alert).toHaveBeenCalledWith('Your progress was not saved. Please try again.');
    expect(docsDone().checked).toBe(true);
  } finally {
    READS['GET /api/resource-completions/7'] = () => reply(200, { completions: [] });
  }
});
