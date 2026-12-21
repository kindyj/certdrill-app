// Stripe subscription state, and the webhook's record of the events it has applied.
//
// `stripe_subscriptions` holds one row per Stripe subscription, written only by the
// webhook (routes/stripeWebhook.js) from the subscription as fetched from Stripe, never
// from an event's payload. Rows are keyed by the subscription, not the user: a user who
// cancels and subscribes again has two, and an event for one subscription only ever
// writes that subscription's row. Whether a user is subscribed is read from these rows by
// functions/stripeSubscriptions.js (isSubscribed).
//
//   - status, price_id, current_period_end, cancel_at_period_end and cancel_at are copied
//     from the Stripe subscription. cancel_at is kept as well as cancel_at_period_end
//     because a subscription in flexible billing mode (Checkout's default) schedules an
//     end-of-period cancellation by setting cancel_at and leaving cancel_at_period_end
//     false.
//   - current_period_end is the latest current_period_end of the subscription's items;
//     the API versions this code uses carry the billing period on items only.
//
// `stripe_events` holds the id of every event the webhook has applied, written in the
// same transaction as the state that event changed. A redelivered event finds its id and
// changes nothing; an event whose processing failed left no id and is applied when Stripe
// retries it.
exports.up = (pgm) => {
  // The foreign key to users needs a brief lock on that table. Give up rather than queue
  // behind a long query with traffic waiting.
  pgm.sql("SET LOCAL lock_timeout = '5s'");

  pgm.createTable('stripe_subscriptions', {
    id:                   { type: 'varchar(255)', primaryKey: true },
    // RESTRICT: a user who holds a subscription row cannot be deleted until the row is dealt with.
    user_id:              { type: 'integer', notNull: true, references: 'users(id)', onDelete: 'RESTRICT' },
    stripe_customer_id:   { type: 'varchar(255)', notNull: true },
    status:               { type: 'varchar(50)', notNull: true },
    price_id:             { type: 'varchar(255)' },
    current_period_end:   { type: 'timestamptz' },
    cancel_at_period_end: { type: 'boolean', notNull: true, default: false },
    cancel_at:            { type: 'timestamptz' },
    updated_at:           { type: 'timestamptz', notNull: true, default: pgm.func('NOW()') },
  });
  pgm.createIndex('stripe_subscriptions', 'user_id');

  pgm.createTable('stripe_events', {
    id:           { type: 'varchar(255)', primaryKey: true },
    type:         { type: 'varchar(255)', notNull: true },
    processed_at: { type: 'timestamptz', notNull: true, default: pgm.func('NOW()') },
  });
};

exports.down = (pgm) => {
  pgm.dropTable('stripe_events');
  pgm.dropTable('stripe_subscriptions');
};
