// stripeSubscriptions.js — a user's subscription state, and how a Stripe event changes it.
//
// isSubscribed(pool, userId) is the one answer to "is this user a paying subscriber?".
// applyStripeEvent(pool, stripe, event) is called by the webhook (routes/stripeWebhook.js)
// with an event whose signature has already been verified.
//
// HOW AN EVENT IS APPLIED. Each handled event names a subscription. In one transaction the
// webhook:
//   1. records the event id in stripe_events; an id already there means a redelivery, which
//      changes nothing;
//   2. takes a lock on that subscription;
//   3. fetches the subscription from Stripe and stores that, never the event's payload;
//   4. commits, so the event id and the state it wrote land together or not at all.
// Any failure rolls the whole transaction back and answers an error, so Stripe delivers the
// event again later.
//
// HOW LONG AN EVENT HOLDS ITS CONNECTION. From BEGIN to COMMIT, which includes the fetch.
// The event stops waiting for Stripe after STRIPE_FETCH_DEADLINE_MS, whatever the network
// does, and a lock wait ends after lock_timeout. The webhook passes in its own small pool
// (functions/stripeWebhookPool.js), so an event never holds one of the app's connections.
//
// ORDER. Stripe does not deliver events in order, and an event's `created` is in seconds,
// so it cannot order them. Because every event stores the subscription as fetched while it
// is processed, an event that arrives late still stores the current state. The remaining
// risk is two events for one subscription processed at once: the one that fetched first
// could commit last and put back the older state. Taking the lock before the fetch makes
// the fetches and the writes happen in the same order, so the state written last is always
// the one fetched last. "Older" therefore means "fetched earlier", and an earlier fetch can
// never be written after a later one.
//
// WHOSE SUBSCRIPTION. A subscription is matched to a user by its own metadata: our users.id
// in metadata[USER_REFERENCE_METADATA_KEY], which the code creating Checkout Sessions sets.
//   - A subscription without that metadata is matched only if it is already stored, to the
//     user stored for it.
//   - A Checkout Session's client_reference_id is a cross-check on that one event: when
//     present it must name the same user, or that event writes nothing and is logged. It
//     never matches a subscription on its own, and it does not stop the subscription's other
//     events (which carry no session reference) from being applied to the metadata's user.
//   - A subscription already stored for one user is never moved to another: metadata naming a
//     different user is a mismatch.
//   - A reference to a users row that does not exist yet fails the write, because the foreign
//     key refuses it; the event is answered with an error, and Stripe retries it.
//   - An event that cannot be matched to a user, or whose references disagree, is left
//     alone: nothing is written, the event is logged and answered as received, since no
//     retry would change it.

const { listenForClientErrors } = require('./clientErrorListener');

// The metadata key on a Stripe subscription that holds our users.id.
const USER_REFERENCE_METADATA_KEY = 'user_id';

// The subscription statuses that give a user the paid plan. Stripe's other statuses are
// incomplete, incomplete_expired, past_due, canceled, unpaid and paused.
const ENTITLED_STATUSES = Object.freeze(['active', 'trialing']);

const IS_SUBSCRIBED_SQL = `
    SELECT EXISTS (
        SELECT 1
        FROM stripe_subscriptions
        WHERE user_id = $1
          AND status = ANY($2::text[])
          AND current_period_end > NOW()
          AND (cancel_at IS NULL OR cancel_at > NOW())
    ) AS subscribed`;

/**
 * @returns {Promise<boolean>} true while the user holds a subscription in an entitled
 *   status whose current period, and any scheduled cancellation, has not yet ended.
 */
async function isSubscribed(pool, userId) {
    const { rows } = await pool.query(IS_SUBSCRIBED_SQL, [userId, ENTITLED_STATUSES]);
    return rows[0].subscribed === true;
}

// The statuses a Stripe subscription never leaves.
const ENDED_STATUSES = Object.freeze(['canceled', 'incomplete_expired']);

const STRIPE_CUSTOMER_SQL = `
    SELECT stripe_customer_id
    FROM stripe_subscriptions
    WHERE user_id = $1
    ORDER BY status = ANY($2::text[]) DESC, status = ANY($3::text[]), current_period_end DESC NULLS LAST, id
    LIMIT 1`;

/**
 * The Stripe customer whose portal the user is sent to. Each checkout makes a new customer,
 * so a user who subscribed again has several: a subscription in an entitled status comes
 * first, then one that has not ended, then the latest period.
 * @returns {Promise<string|null>} null when no subscription is stored for the user.
 */
async function stripeCustomerOf(pool, userId) {
    const { rows } = await pool.query(STRIPE_CUSTOMER_SQL, [userId, ENTITLED_STATUSES, ENDED_STATUSES]);
    return rows[0]?.stripe_customer_id ?? null;
}

// ---------------------------------------------------------------------------------------
// Applying an event

// The events the webhook handles, and where each one names its subscription.
const idOf = (value) => (typeof value === 'string' ? value : value?.id) || null;

// Only a session in subscription mode has a subscription; any other names none.
const fromCheckoutSession = (session) => ({ subscriptionId: idOf(session.subscription), clientReferenceId: session.client_reference_id ?? null });

function fromInvoice(invoice) {
    // API versions from 2025-03-31 name the subscription under parent; older ones at the top level.
    const subscription = invoice.parent?.subscription_details?.subscription ?? invoice.subscription;
    return { subscriptionId: idOf(subscription), clientReferenceId: null };
}

const fromSubscription = (subscription) => ({ subscriptionId: idOf(subscription), clientReferenceId: null });

const HANDLED_EVENTS = Object.freeze({
    'checkout.session.completed': fromCheckoutSession,
    'checkout.session.async_payment_succeeded': fromCheckoutSession,
    'checkout.session.async_payment_failed': fromCheckoutSession,
    'invoice.paid': fromInvoice,
    'invoice.payment_failed': fromInvoice,
    'customer.subscription.updated': fromSubscription,
    'customer.subscription.deleted': fromSubscription,
});

/** @returns {null|{subscriptionId:string, clientReferenceId:string|null}} */
function subscriptionNamedBy(event) {
    const read = HANDLED_EVENTS[event.type];
    const object = event.data?.object;
    if (!read || !object) return null;
    const named = read(object);
    return named && named.subscriptionId ? named : null;
}

// users.id is a 4-byte integer; anything else is not one of our references.
const MAX_USER_ID = 2147483647;
function parseUserId(value) {
    if (typeof value !== 'string' || !/^[1-9][0-9]{0,9}$/.test(value)) return null;
    const id = Number(value);
    return id <= MAX_USER_ID ? id : null;
}

// A reference is present when it is set and not empty.
const isPresent = (value) => value !== undefined && value !== null && value !== '';

/**
 * The users.id the subscription belongs to (see WHOSE SUBSCRIPTION above).
 * @param {number|null} storedUserId - the user already stored for this subscription, if any
 * @returns {{userId:number}|{error:'no_user_reference'|'invalid_user_reference'|'user_reference_mismatch'}}
 */
function userReferenceOf(subscription, clientReferenceId, storedUserId) {
    const metadataValue = subscription.metadata?.[USER_REFERENCE_METADATA_KEY];
    const fromMetadata = parseUserId(metadataValue);
    if (isPresent(metadataValue) && fromMetadata === null) return { error: 'invalid_user_reference' };

    const userId = fromMetadata ?? storedUserId;
    if (userId === null) return { error: 'no_user_reference' };
    if (storedUserId !== null && storedUserId !== userId) return { error: 'user_reference_mismatch' };
    if (isPresent(clientReferenceId) && parseUserId(clientReferenceId) !== userId) {
        return { error: 'user_reference_mismatch' };
    }
    return { userId };
}

/**
 * The latest current_period_end of the subscription's items, in Unix seconds, or null.
 * A subscription whose items renew on different dates is paid up to the last of them.
 */
function currentPeriodEnd(subscription) {
    const ends = (subscription.items?.data ?? [])
        .map((item) => item.current_period_end)
        .filter((end) => Number.isInteger(end));
    return ends.length ? Math.max(...ends) : null;
}

// The longest an event waits for Stripe's answer. An event that has none by then fails,
// writes nothing and releases its connection, and Stripe delivers it again later.
const STRIPE_FETCH_DEADLINE_MS = 5_000;

/**
 * Settles as `promise` does, or rejects once `ms` have passed. A later answer is ignored,
 * and a later failure is handled here, so it is never an unhandled rejection.
 */
function withDeadline(promise, ms) {
    let timer;
    const deadline = new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Stripe did not answer within ${ms} ms`)), ms);
    });
    return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

// The longest any lock wait in an event's transaction may last: a second event for the same
// subscription waits for the first, which holds the lock for at most its fetch and a few
// statements. A wait that times out fails the event, and Stripe delivers it again later.
const LOCK_TIMEOUT_SQL = "SET LOCAL lock_timeout = '10s'";

const CLAIM_EVENT_SQL = `
    INSERT INTO stripe_events (id, type) VALUES ($1, $2)
    ON CONFLICT (id) DO NOTHING
    RETURNING id`;

// pg_advisory_xact_lock(int4, int4), keyed by the subscription. The first key keeps these
// locks apart from the scheduled generation cap's (functions/scheduledGenerationCount.js).
const SUBSCRIPTION_LOCK_KEY = 4128;
const LOCK_SUBSCRIPTION_SQL = 'SELECT pg_advisory_xact_lock($1, hashtext($2))';

const STORED_USER_SQL = 'SELECT user_id FROM stripe_subscriptions WHERE id = $1';

// An update never changes user_id: a stored subscription keeps its user.
const UPSERT_SUBSCRIPTION_SQL = `
    INSERT INTO stripe_subscriptions
        (id, user_id, stripe_customer_id, status, price_id,
         current_period_end, cancel_at_period_end, cancel_at, updated_at)
    VALUES ($1, $2, $3, $4, $5, to_timestamp($6), $7, to_timestamp($8), NOW())
    ON CONFLICT (id) DO UPDATE SET
        stripe_customer_id = EXCLUDED.stripe_customer_id,
        status = EXCLUDED.status,
        price_id = EXCLUDED.price_id,
        current_period_end = EXCLUDED.current_period_end,
        cancel_at_period_end = EXCLUDED.cancel_at_period_end,
        cancel_at = EXCLUDED.cancel_at,
        updated_at = NOW()`;

/**
 * Applies one verified Stripe event.
 *
 * @param {object} stripe - a Stripe client (functions/stripeClient.js)
 * @returns {Promise<
 *     {result:'applied', subscriptionId:string, userId:number, status:string}
 *   | {result:'duplicate'}
 *   | {result:'ignored'}
 *   | {result:'unmatched', reason:'no_user_reference'|'invalid_user_reference'|'user_reference_mismatch', subscriptionId:string}>}
 *   Only 'applied' writes anything. 'ignored' is an event that names no subscription;
 *   'unmatched' a subscription that cannot be matched to a user.
 * @throws when the fetch from Stripe fails or has no answer within STRIPE_FETCH_DEADLINE_MS,
 *   or a query fails, including a write for a user whose record does not exist yet; nothing
 *   is written.
 */
async function applyStripeEvent(pool, stripe, event) {
    const named = subscriptionNamedBy(event);
    if (!named) return { result: 'ignored' };
    const { subscriptionId, clientReferenceId } = named;

    const client = await pool.connect();
    const detachErrorListener = listenForClientErrors(client, 'stripe-webhook');
    let outcome;
    try {
        await client.query('BEGIN');
        await client.query(LOCK_TIMEOUT_SQL);
        const claimed = await client.query(CLAIM_EVENT_SQL, [event.id, event.type]);
        if (claimed.rowCount === 0) {
            outcome = { result: 'duplicate' };
        } else {
            await client.query(LOCK_SUBSCRIPTION_SQL, [SUBSCRIPTION_LOCK_KEY, subscriptionId]);
            const subscription = await withDeadline(stripe.subscriptions.retrieve(subscriptionId), STRIPE_FETCH_DEADLINE_MS);
            const stored = await client.query(STORED_USER_SQL, [subscriptionId]);
            const reference = userReferenceOf(subscription, clientReferenceId, stored.rows[0]?.user_id ?? null);
            if (reference.error) {
                outcome = { result: 'unmatched', reason: reference.error, subscriptionId };
            } else {
                await client.query(UPSERT_SUBSCRIPTION_SQL, [
                    subscriptionId,
                    reference.userId,
                    idOf(subscription.customer),
                    subscription.status,
                    subscription.items?.data?.[0]?.price?.id ?? null,
                    currentPeriodEnd(subscription),
                    subscription.cancel_at_period_end === true,
                    Number.isInteger(subscription.cancel_at) ? subscription.cancel_at : null,
                ]);
                outcome = { result: 'applied', subscriptionId, userId: reference.userId, status: subscription.status };
            }
        }
        await client.query(outcome.result === 'applied' ? 'COMMIT' : 'ROLLBACK');
    } catch (err) {
        // Releasing with the error discards the connection, which ends its transaction.
        // A connection that can still roll back is kept.
        let discard = err;
        try {
            await client.query('ROLLBACK');
            discard = undefined;
        } catch (_rollbackError) { /* discard the connection below */ }
        detachErrorListener();
        client.release(discard);
        throw err;
    }
    detachErrorListener();
    client.release();
    return outcome;
}

module.exports = {
    USER_REFERENCE_METADATA_KEY,
    ENTITLED_STATUSES,
    HANDLED_EVENTS,
    SUBSCRIPTION_LOCK_KEY,
    STRIPE_FETCH_DEADLINE_MS,
    isSubscribed,
    stripeCustomerOf,
    applyStripeEvent,
};
