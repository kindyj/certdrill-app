// stripeWebhookPool.js — the Stripe webhook's own database connections.
//
// An event holds a connection from BEGIN to COMMIT, and that includes the fetch from Stripe
// (up to STRIPE_FETCH_DEADLINE_MS) and any wait behind another event for the same
// subscription (up to lock_timeout); see functions/stripeSubscriptions.js. The webhook takes
// its connections from this pool, never from the app's, so an event no longer holds one of
// the app's database connections while it waits on Stripe. When both of these are in use,
// a further event waits up to connectionTimeoutMillis for one and is otherwise answered 500,
// so Stripe delivers it again.
//
// server.js passes the app pool's connection settings; only the size differs. The router
// builds the pool on the first verified event (routes/stripeWebhook.js), so a server without
// the Stripe settings never builds it, and pg opens a connection only when one is needed.

const { Pool } = require('pg');

const STRIPE_WEBHOOK_POOL_MAX = 2;

function createStripeWebhookPool(settings) {
    const pool = new Pool({ ...settings, max: STRIPE_WEBHOOK_POOL_MAX });
    // An idle connection that the server or the network drops emits 'error' on the pool;
    // without a listener that would end the process.
    pool.on('error', (err) => {
        console.error('[stripe-webhook] an idle database connection failed:', err.message);
    });
    return pool;
}

module.exports = { STRIPE_WEBHOOK_POOL_MAX, createStripeWebhookPool };
