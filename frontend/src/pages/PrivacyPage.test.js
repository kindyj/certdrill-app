import React from 'react';
import PrivacyPage from './PrivacyPage';
import { render, text } from '../testing/dom.testutil';

jest.mock('react-router', () => ({
  Link: ({ to, children, ...rest }) => <a href={to} {...rest}>{children}</a>,
}));

let view;

afterEach(() => {
  view.unmount();
});

test.each([
  'When a daily limit on free questions applies to your account, we store which study questions we send you and on what date, to apply the limit.',
  'If you subscribe, Stripe and its affiliates process your payments for us. You need to give Stripe your payment details to subscribe.',
  'To provide and manage your subscription, we receive from Stripe and store, linked to your account, your Stripe customer and subscription identifiers, the identifier of the price you pay, the subscription status, when the current billing period ends and any cancellation.',
  'When you pay, Stripe also makes your name, email address, billing address and payment records available to us.',
  'We do not store the email address from that token, or your password — Microsoft manages credentials entirely.',
  'On its payment pages, Stripe collects information about your device and your activity, and may use it, and make it available to other Stripe users, to detect and block fraud.',
  'Your account number, the plan you choose, and your Stripe customer and subscription identifiers once you have them. Stripe collects your payment details itself',
  'Records linked to your account that are kept for the free question limit and for subscriptions are stored for as long as your account exists.',
])('the privacy page states: %s', async (statement) => {
  view = await render(<PrivacyPage />);
  expect(text(view.container)).toContain(statement);
});

test('the privacy page heads its new sections and names Stripe and its purpose in the providers table', async () => {
  view = await render(<PrivacyPage />);
  const headings = [...view.container.querySelectorAll('h3')].map((h) => h.textContent);
  expect(headings).toContain('Free question limit');
  expect(headings).toContain('Subscriptions and payments');
  const rows = [...view.container.querySelectorAll('tbody tr')].map((row) => [...row.cells].map((cell) => cell.textContent));
  expect(rows.map((cells) => cells.slice(0, 2))).toContainEqual(['Stripe and its affiliates', 'Subscription payments, if you subscribe']);
});
