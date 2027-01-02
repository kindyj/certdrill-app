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

test('the FAQ lists the Profile Overview stats by the names of their tiles', async () => {
  view = await render(<FaqPage />);
  expect(text(view.container)).toContain(
    'Visit the Profile page (top-right menu) for an Overview of your stats: questions answered, recall accuracy, topics studied, study days, and day streak.',
  );
  expect(text(view.container)).not.toMatch(/average confidence/i);
});
