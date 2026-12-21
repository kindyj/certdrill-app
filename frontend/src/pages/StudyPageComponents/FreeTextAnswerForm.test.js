import React from 'react';
import FreeTextAnswerForm from './FreeTextAnswerForm';
import {
  render, submit, changeValue, find, text, reply, networkError,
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
  mockAuthFetch.mockImplementation(() => reply(200, { similarity: 1 }));
  const c = await answer('443');

  expect(text(c)).toContain('100% match');
  expect(onDone).toHaveBeenCalledWith(1);
});
