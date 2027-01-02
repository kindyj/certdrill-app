import React from 'react';
import ProgressHistoryChart from './ProgressHistoryChart';
import { render } from '../testing/dom.testutil';

// ResponsiveContainer measures the page before it draws, and jsdom has no layout to
// measure. Give the real chart a fixed size so that it draws its SVG.
jest.mock('recharts', () => ({
  ...jest.requireActual('recharts'),
  ResponsiveContainer: ({ children }) => require('react').cloneElement(children, { width: 400, height: 150 }),
}));

const TOPICS = [{
  topic_id: 1,
  topic_name: 'Networking',
  series: [
    { day: '2026-12-19', confidence: 3, accuracy: 50 },
    { day: '2026-12-20', confidence: 6, accuracy: 75 },
  ],
}];

// Rendered into a DOM rather than to a static string: recharts draws its SVG only after
// mounting, and the SVG is where it would add a role and a tab stop of its own.
let view;

const mount = async () => {
  view = await render(<ProgressHistoryChart topics={TOPICS} />);
};

afterEach(() => {
  view.unmount();
});

test('the chart is one named image', async () => {
  await mount();
  const image = view.container.querySelector('[role="img"]');
  expect(image).not.toBeNull();
  expect(image.getAttribute('aria-label')).toBe('Networking: confidence and accuracy over the last 2 days');
  // The drawing is inside the image, and takes no role or tab stop of its own.
  expect(image.querySelector('svg.recharts-surface')).not.toBeNull();
  expect(image.querySelector('[role="application"]')).toBeNull();
  expect(image.querySelector('[tabindex="0"]')).toBeNull();
});

test('the data table disclosure is named for its topic', async () => {
  await mount();
  const summary = view.container.querySelector('summary');
  expect(summary.textContent).toBe('Data table for Networking');
  expect(summary.querySelector('.sr-only').textContent).toBe(' for Networking');
});
