import React from 'react';
import FaqPage from './FaqPage';
import { render, text } from '../testing/dom.testutil';

jest.mock('react-router', () => ({
  Link: ({ to, children, ...rest }) => <a href={to} {...rest}>{children}</a>,
}));

let view;

afterEach(() => {
  view.unmount();
});

test('the FAQ says a study goal is set on the Study page', async () => {
  view = await render(<FaqPage />);
  expect(text(view.container)).toContain('On the Study page, choose a topic and set a target date in the sidebar.');
});
