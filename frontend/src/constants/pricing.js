// The only place prices and the free limit are written in the frontend. Stripe charges the
// price it holds for each plan key, so a change here must match the price set there.
export const PLANS = [
  { key: 'monthly', name: 'Monthly', price: '$10', period: 'a month', renewal: 'Renews automatically every month.' },
  { key: 'annual', name: 'Annual', price: '$80', period: 'a year', renewal: 'Renews automatically every year.' },
];

// Shown when GET /api/me has not given the server's own figure (a signed-out visitor).
export const FREE_DAILY_LIMIT = 5;
