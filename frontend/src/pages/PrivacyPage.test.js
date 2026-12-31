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
  'On its payment pages, Stripe collects information about your device and your activity, and may use it, and make it available to other Stripe users, to detect and block fraud.',
  'Your account number, and your Stripe customer identifier once you have one. Stripe collects your payment details itself',
  'Records kept for the free question limit and for subscriptions are stored for as long as your account exists.',
])('the privacy page states: %s', async (statement) => {
  view = await render(<PrivacyPage />);
  expect(text(view.container)).toContain(statement);
});
