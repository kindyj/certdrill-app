import React from 'react';
import Study from './StudyPage';
import { render, click, button, text, reply, networkError } from '../testing/dom.testutil';

// Generate is a paid call. The list hides its button once nothing is left today, so a plain
// button stands in for the list here to reach the page's own refusal.

const mockAuthFetch = jest.fn();
jest.mock('../hooks/useAuthFetch', () => ({ useAuthFetch: () => ({ authFetch: mockAuthFetch }) }));
let mockMe;
jest.mock('../context/RolesContext', () => ({ useRoles: () => mockMe }));
jest.mock('react-router', () => ({
  Link: ({ to, children, ...rest }) => <a href={to} {...rest}>{children}</a>,
}));
jest.mock('./StudyPageComponents/QuestionsList', () => ({ onGenerateQuestion }) => (
  <button onClick={onGenerateQuestion}>generate</button>
));

afterEach(() => localStorage.clear());

test.each([
  ['refused with the upgrade prompt once nothing is left today', 5, 0],
  ['sent while some of the allowance is left', 4, 1],
])('a generation request is %s', async (_, served, sent) => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(window, 'alert').mockImplementation(() => {});
  mockMe = { isAdmin: false, paywall: { enabled: true, limit: 5, served, unlimited: false }, refresh: jest.fn() };
  localStorage.setItem('studySelectedDomain', '1');
  localStorage.setItem('studySelectedTopic', '3');
  mockAuthFetch.mockReset().mockImplementation((url) => (
    url.includes('/with-goal') ? reply(200, { questions: [], goal: {} }) : networkError()
  ));
  const view = await render(<Study />);
  await click(button(view.container, 'generate'));
  expect(mockAuthFetch.mock.calls.filter(([url]) => url.includes('/chatgpt/generate/'))).toHaveLength(sent);
  expect(text(view.container).includes("You have used today's 5 free questions")).toBe(served === 5);
  view.unmount();
  jest.restoreAllMocks();
});