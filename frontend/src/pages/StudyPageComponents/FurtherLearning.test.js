import React, { act } from 'react';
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
    comments: [
      { id: 5, user_id: 1, body: 'Port 443 is also used by QUIC.', created_at: '2026-12-01T00:00:00Z' },
      { id: 6, user_id: 1, body: 'TLS 1.3 uses it too.', created_at: '2026-12-02T00:00:00Z' },
    ],
    viewer_user_id: 1,
  }),
  'GET /api/resource-completions/7': () => reply(200, { completions: [] }),
};

let unexpected;
let calls;

// Answers each write from its list, one reply per call; a reply is given the request's
// options. `reads` replaces one of the reads above for a test.
function serve(writes = {}, reads = {}) {
  const queues = Object.fromEntries(Object.entries(writes).map(([k, v]) => [k, [...v]]));
  mockAuthFetch.mockImplementation((url, options = {}) => {
    const key = `${options.method || 'GET'} ${url.replace(/^.*?(\/api\/)/, '$1')}`;
    calls.push({ key, options, body: options.body ? JSON.parse(options.body) : undefined });
    if (queues[key]) return queues[key].shift()(options);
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

async function show(question = QUESTION) {
  view = await render(<FurtherLearning Question={question} selectedTopic="3" />);
  return view.container;
}

beforeEach(() => {
  unexpected = [];
  calls = [];
  mockAuthFetch.mockReset();
  window.alert = jest.fn();
});

afterEach(() => {
  jest.useRealTimers();
  view.unmount();
  expect(unexpected).toEqual([]);
});

test('a vote the server rejects is taken back and the user is told; the retry can succeed', async () => {
  serve({
    'POST /api/video-ratings': [
      () => reply(500, { error: 'Database query error' }),
      // Other people have voted too: the score shown is the server's, not this vote alone.
      () => reply(200, { vote: 1, score: 5 }),
    ],
  });
  const c = await show();
  await click(button(c, '👍'));

  expect(sent('POST /api/video-ratings')[0].body).toEqual({ questionId: 7, videoType: 'top', vote: 1 });
  expect(sent('POST /api/video-ratings')[0].options.headers).toEqual(JSON_BODY);
  expect(window.alert).toHaveBeenCalledTimes(1);
  expect(window.alert).toHaveBeenCalledWith('Your vote was not saved. Please try again.');
  expect(find(c, '.further-vote-score').textContent).toBe('0');
  expect(button(c, '👍').className).not.toContain('active');

  await click(button(c, '👍'));
  expect(find(c, '.further-vote-score').textContent).toBe('+5');
  expect(button(c, '👍').className).toContain('active');
  expect(window.alert).toHaveBeenCalledTimes(1);
});

test('a vote on one video is sent for that video and leaves the other video as it was', async () => {
  const twoVideos = { ...QUESTION, short_youtube_video: 'https://www.youtube.com/watch?v=brief' };
  serve(
    { 'POST /api/video-ratings': [() => reply(200, { vote: -1, score: 1 })] },
    { 'GET /api/video-ratings/7': () => reply(200, { short: { score: 2, userVote: null }, top: { score: 3, userVote: 1 } }) },
  );
  const c = await show(twoVideos);
  const [shortVideo, topVideo] = c.querySelectorAll('.further-video-block');
  await click(button(shortVideo, '👎'));

  expect(sent('POST /api/video-ratings')[0].body).toEqual({ questionId: 7, videoType: 'short', vote: -1 });
  expect(find(shortVideo, '.further-vote-score').textContent).toBe('+1');
  expect(button(shortVideo, '👎').className).toContain('active');
  expect(find(topVideo, '.further-vote-score').textContent).toBe('+3');
  expect(button(topVideo, '👍').className).toContain('active');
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
  expect(text(c)).toContain('TLS 1.3 uses it too.');
  expect(window.alert).toHaveBeenCalledTimes(1);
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

  expect(sent('POST /api/labguides/chatgpt')[0].body).toEqual({ topicId: '3', topicAnswer: '443', questionId: 7 });
  expect(sent('POST /api/labguides/chatgpt')[0].options.headers).toEqual(JSON_BODY);
  expect(window.alert).toHaveBeenCalledWith("The lab guide was not generated. You've reached your daily limit of 10. Try again tomorrow.");
  expect(button(c, '+ Generate Lab Guide (~60s)')).not.toBeNull();

  await click(button(c, '+ Generate Lab Guide (~60s)'));
  expect(find(c, '.further-lab-guide').innerHTML).toBe('<p>Step 1: open a terminal.</p>');
  expect(window.alert).toHaveBeenCalledTimes(1);
});

// A request the server never answers: it ends only when the request is aborted.
function untilAborted(options) {
  return new Promise((resolve, reject) => {
    options.signal?.addEventListener('abort', () => {
      const err = new Error('The operation was aborted.');
      err.name = 'AbortError';
      reject(err);
    });
  });
}

// With timers faked, lets pending promises and the updates they cause finish.
async function flushPromises() {
  await act(async () => {
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  });
}

async function clickNow(element) {
  await act(async () => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
  await flushPromises();
}

test('a lab guide request with no reply within 120 seconds says it timed out, and one answered in time is not aborted later', async () => {
  serve({
    'POST /api/labguides/chatgpt': [
      (options) => untilAborted(options),
      () => reply(200, { data: '<p>Step 1: open a terminal.</p>' }),
    ],
  });
  const c = await show();

  jest.useFakeTimers();
  await clickNow(button(c, '+ Generate Lab Guide (~60s)'));
  await act(async () => { jest.advanceTimersByTime(119999); });
  await flushPromises();
  expect(text(c)).toContain('Generating lab guide…');
  expect(window.alert).not.toHaveBeenCalled();

  await act(async () => { jest.advanceTimersByTime(1); });
  await flushPromises();
  expect(window.alert).toHaveBeenCalledWith('The lab guide was not generated. The request timed out. Please try again.');
  expect(button(c, '+ Generate Lab Guide (~60s)')).not.toBeNull();

  await clickNow(button(c, '+ Generate Lab Guide (~60s)'));
  expect(text(c)).toContain('Step 1: open a terminal.');
  await act(async () => { jest.advanceTimersByTime(120000); });
  expect(sent('POST /api/labguides/chatgpt')[1].options.signal.aborted).toBe(false);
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

  expect(sent('POST /api/resource-completions')[0].body).toEqual({ question_id: 7, resource_type: 'docs' });
  expect(sent('POST /api/resource-completions')[0].options.headers).toEqual(JSON_BODY);
  expect(window.alert).toHaveBeenCalledWith('Your progress was not saved. Please try again.');
  expect(docsDone().checked).toBe(false);

  await click(docsDone());
  expect(docsDone().checked).toBe(true);
  expect(window.alert).toHaveBeenCalledTimes(1);
});

test('taking back a rejected tick or un-tick leaves the other ticks as they were', async () => {
  const videoDone = (c) => find(c, '.further-video-block input[type="checkbox"]');
  const docsDone = (c) => find(c, '.further-docs input[type="checkbox"]');

  serve(
    { 'POST /api/resource-completions': [() => reply(500, {})] },
    { 'GET /api/resource-completions/7': () => reply(200, { completions: ['video'] }) },
  );
  let c = await show();
  await click(docsDone(c));
  expect(window.alert).toHaveBeenCalledTimes(1);
  expect(docsDone(c).checked).toBe(false);
  expect(videoDone(c).checked).toBe(true);
  view.unmount();

  serve(
    { 'DELETE /api/resource-completions/7/docs': [() => reply(500, {})] },
    { 'GET /api/resource-completions/7': () => reply(200, { completions: ['video', 'docs'] }) },
  );
  c = await show();
  await click(docsDone(c));
  expect(window.alert).toHaveBeenCalledTimes(2);
  expect(docsDone(c).checked).toBe(true);
  expect(videoDone(c).checked).toBe(true);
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
