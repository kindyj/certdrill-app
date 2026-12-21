import React, { act } from 'react';
import FreeTextAnswerForm from './FreeTextAnswerForm';
import {
  render, submit, changeValue, button, find, text, reply, networkError,
} from '../../testing/dom.testutil';

const mockAuthFetch = jest.fn();
jest.mock('../../hooks/useAuthFetch', () => ({
  useAuthFetch: () => ({ authFetch: mockAuthFetch }),
}));

let view;
let onDone;

async function answer(typed) {
  onDone = jest.fn();
  view = await render(<FreeTextAnswerForm correctAnswer="443" onDone={onDone} disabled={false} />);
  await changeValue(find(view.container, 'input'), typed);
  await submit(find(view.container, 'form'));
  return view.container;
}

beforeEach(() => mockAuthFetch.mockReset());
afterEach(() => {
  jest.useRealTimers();
  view.unmount();
});

test('a check the server rejects shows the error and reports no result', async () => {
  mockAuthFetch.mockImplementation(() => reply(500, { error: 'Failed to compute similarity.' }));
  const c = await answer('443');

  expect(text(c)).toContain('Your answer could not be checked. Please try again.');
  expect(text(c)).not.toContain('% match');
  expect(onDone).not.toHaveBeenCalled();
  expect(find(c, 'button[type="submit"]').disabled).toBe(false);
});

test('a 429 shows the server text that says when to try again', async () => {
  mockAuthFetch.mockImplementation(() => reply(429, { error: 'Too many requests. Please try again in about 2 minutes.' }));
  const c = await answer('443');

  expect(text(c)).toContain('Your answer could not be checked. Too many requests. Please try again in about 2 minutes.');
  expect(onDone).not.toHaveBeenCalled();
});

test('a check that gets no response reports no result', async () => {
  mockAuthFetch.mockImplementation(() => networkError());
  const c = await answer('443');

  expect(text(c)).toContain('Your answer could not be checked. Please try again.');
  expect(onDone).not.toHaveBeenCalled();
});

test('a check the server answers shows the match and moves on', async () => {
  mockAuthFetch.mockImplementation(() => reply(200, { similarity: 0.42 }));
  const c = await answer(' Port 443 ');

  expect(text(c)).toContain('42% match');
  expect(text(c)).not.toContain('could not be checked');
  expect(onDone).toHaveBeenCalledTimes(1);
  expect(onDone).toHaveBeenCalledWith(0.42);

  expect(mockAuthFetch).toHaveBeenCalledTimes(1);
  const [url, options] = mockAuthFetch.mock.calls[0];
  expect(url).toMatch(/\/api\/compute-similarity$/);
  expect(options.method).toBe('POST');
  expect(options.headers).toEqual({ 'Content-Type': 'application/json' });
  expect(JSON.parse(options.body)).toEqual({ text1: 'port 443', text2: '443' });
});

test('an answer of spaces only is not sent, and says why', async () => {
  // The form logs the error it shows.
  const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
  const c = await answer('   ');
  logged.mockRestore();

  expect(text(c)).toContain('Both text fields are required.');
  expect(mockAuthFetch).not.toHaveBeenCalled();
  expect(onDone).not.toHaveBeenCalled();
});

// A check the server never answers: it ends only when the request is aborted.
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

async function submitNow(form) {
  await act(async () => {
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await flushPromises();
}

test('a check that gets no reply within 15 seconds says it timed out, and one answered in time is not aborted later', async () => {
  const replies = [(options) => untilAborted(options), () => reply(200, { similarity: 0.95 })];
  mockAuthFetch.mockImplementation((url, options) => replies.shift()(options));
  onDone = jest.fn();
  view = await render(<FreeTextAnswerForm correctAnswer="443" onDone={onDone} disabled={false} />);
  const c = view.container;
  await changeValue(find(c, 'input'), '443');

  jest.useFakeTimers();
  await submitNow(find(c, 'form'));
  await act(async () => { jest.advanceTimersByTime(14999); });
  await flushPromises();
  expect(button(c, 'Checking…')).not.toBeNull();
  expect(text(c)).not.toContain('could not be checked');

  await act(async () => { jest.advanceTimersByTime(1); });
  await flushPromises();
  expect(text(c)).toContain('Your answer could not be checked. The request timed out. Please try again.');
  expect(onDone).not.toHaveBeenCalled();
  expect(button(c, 'Submit').disabled).toBe(false);

  await submitNow(find(c, 'form'));
  expect(text(c)).toContain('95% match');
  await act(async () => { jest.advanceTimersByTime(15000); });
  expect(mockAuthFetch.mock.calls[1][1].signal.aborted).toBe(false);
});
