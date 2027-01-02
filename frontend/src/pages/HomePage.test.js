import React from 'react';
import HomePage from './HomePage';
import { render, text, reply, networkError } from '../testing/dom.testutil';

jest.mock('react-router', () => ({
  Link: ({ to, children, ...rest }) => <a href={to} {...rest}>{children}</a>,
}));

const NOT_LOADED = 'The daily question could not be loaded. Reload the page to try again.';
const realFetch = global.fetch;
let view;
let logged;

beforeEach(() => { logged = jest.spyOn(console, 'error').mockImplementation(() => {}); });

afterEach(() => {
  view.unmount();
  global.fetch = realFetch;
  logged.mockRestore();
});

test.each([
  ['answered with a 500', () => reply(500, { error: 'Database query error' })],
  ['not answered', () => networkError()],
])('a daily question that is %s leaves the rest of the page', async (_, answer) => {
  global.fetch = jest.fn(answer);
  view = await render(<HomePage />);
  expect(text(view.container)).toContain(NOT_LOADED);
  expect(text(view.container)).toContain('Everything you need to pass');
  expect(text(view.container)).toContain('A study session in five steps');
});

test('a daily question that loads is shown', async () => {
  global.fetch = jest.fn(() => reply(200, {
    question_text: 'Which port does HTTPS use?', options: ['443', '80'], correct_answer: '443',
  }));
  view = await render(<HomePage />);
  expect(text(view.container)).toContain('Which port does HTTPS use?');
  expect(text(view.container)).not.toContain(NOT_LOADED);
});
