const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { Pool } = require('pg');
const { databaseTestsSkipped, withRolledBackTransaction } = require('../functions/testDatabase.testutil');

// What Stripe's events do to a user's subscription, through the real webhook and the real
// SQL. These run against PostgreSQL (see ../functions/testDatabase.testutil.js) and are
// skipped without one. Stripe itself is replaced by a stand-in whose subscriptions the
// tests set; signatures are still checked by the SDK's own helper.

// The stand-in SDK goes in before the router is loaded (see stripeWebhook.testutil.js).
const {
    installFakeStripe,
    withStripeEnv,
    nowSeconds,
    makeEvent,
    makeSubscription,
    listen,
    deliver,
    get,
    captureConsole,
} = require('./stripeWebhook.testutil');
const fakeStripe = installFakeStripe();
const defaultRetrieve = fakeStripe.retrieve;
const stripeWebhook = require('./stripeWebhook');
const me = require('./me');
const { isSubscribed, applyStripeEvent, ENTITLED_STATUSES, SUBSCRIPTION_LOCK_KEY } = require('../functions/stripeSubscriptions');
const { createStripeWebhookPool } = require('../functions/stripeWebhookPool');

const skip = databaseTestsSkipped();

const LEARNER = 900101;
const LEARNER_OID = 'dbtest-stripe-learner';
const OTHER = 900102;
const NOT_YET_SAVED = 900199;

const FIXTURE = `
  INSERT INTO users (id, azure_oid) VALUES (${LEARNER}, '${LEARNER_OID}'), (${OTHER}, 'dbtest-stripe-other');
`;

// Runs `fn` against the webhook and GET /api/me, mounted as server.js mounts them, on a
// pool whose work is rolled back.
async function withApp(fn) {
    fakeStripe.subscriptions.clear();
    fakeStripe.retrieved.length = 0;
    fakeStripe.retrieve = defaultRetrieve;
    await withStripeEnv(() => withRolledBackTransaction(async (pool) => {
        await pool.query(FIXTURE);
        const app = express();
        app.use('/api/stripe/webhook', stripeWebhook(() => pool));
        app.use(express.json());
        app.use('/api', (req, _res, next) => { req.auth = { oid: req.headers['x-oid'] }; next(); });
        app.use('/api', me(pool));
        const server = await listen(app);
        const helpers = {
            pool,
            send: (event) => deliver(server.port, event),
            plan: async (oid = LEARNER_OID) => {
                const res = await get(server.port, '/api/me', oid);
                assert.equal(res.status, 200);
                return res.body.plan;
            },
            row: async (subscriptionId) => (await pool.query(
                `SELECT user_id, stripe_customer_id, status, price_id, cancel_at_period_end,
                        EXTRACT(EPOCH FROM current_period_end)::bigint AS current_period_end,
                        EXTRACT(EPOCH FROM cancel_at)::bigint AS cancel_at
                 FROM stripe_subscriptions WHERE id = $1`, [subscriptionId])).rows[0],
            recorded: async (eventId) => (await pool.query('SELECT 1 FROM stripe_events WHERE id = $1', [eventId])).rowCount === 1,
            subscriptionCount: async () => Number((await pool.query(
                'SELECT COUNT(*) AS n FROM stripe_subscriptions WHERE user_id = ANY($1)', [[LEARNER, OTHER, NOT_YET_SAVED]])).rows[0].n),
        };
        try {
            await fn(helpers);
        } finally {
            await server.close();
        }
    }));
}

// Stripe's side: what subscriptions.retrieve returns for `id` from now on.
const stripeHas = (id, fields) => fakeStripe.subscriptions.set(id, makeSubscription(id, fields));

const checkoutSession = (subscription, clientReferenceId = String(LEARNER), mode = 'subscription') => ({
    id: `cs_test_${subscription}`, object: 'checkout.session', mode, subscription, client_reference_id: clientReferenceId,
});
const invoiceFor = (subscription) => ({ id: `in_test_${subscription}`, object: 'invoice', parent: { type: 'subscription_details', subscription_details: { subscription } } });
const subscriptionPayload = (subscription, status = 'active') => ({ id: subscription, object: 'subscription', status });

test('a signed checkout event moves a user to subscribed and a cancellation moves them back', { skip }, () => withApp(async ({ send, plan, row }) => {
    assert.equal(await plan(), 'free');

    const periodEnd = nowSeconds() + 30 * 86400;
    stripeHas('sub_test_main', { userId: LEARNER, customer: 'cus_test_main', price: 'price_test_annual', periodEnd });
    const completed = await send(makeEvent('evt_test_completed', 'checkout.session.completed', checkoutSession('sub_test_main')));
    assert.equal(completed.status, 200);
    assert.deepEqual(fakeStripe.retrieved, ['sub_test_main'], 'the subscription is fetched from the (stand-in) SDK');
    assert.deepEqual(await row('sub_test_main'), {
        user_id: LEARNER, stripe_customer_id: 'cus_test_main', status: 'active', price_id: 'price_test_annual',
        cancel_at_period_end: false, current_period_end: String(periodEnd), cancel_at: null,
    });
    assert.equal(await plan(), 'subscribed');

    stripeHas('sub_test_main', { userId: LEARNER, customer: 'cus_test_main', status: 'canceled', periodEnd });
    const deleted = await send(makeEvent('evt_test_deleted', 'customer.subscription.deleted', subscriptionPayload('sub_test_main', 'canceled')));
    assert.equal(deleted.status, 200);
    assert.equal((await row('sub_test_main')).status, 'canceled');
    assert.equal(await plan(), 'free');
}));

test('each handled event type stores the subscription it names', { skip }, () => withApp(async ({ send, row }) => {
    const cases = [
        ['checkout.session.completed', (sub) => checkoutSession(sub), 'active'],
        ['checkout.session.async_payment_succeeded', (sub) => checkoutSession(sub), 'active'],
        ['checkout.session.async_payment_failed', (sub) => checkoutSession(sub), 'incomplete'],
        ['invoice.paid', invoiceFor, 'active'],
        ['invoice.payment_failed', invoiceFor, 'past_due'],
        // An invoice from an API version before 2025-03-31 names it at the top level.
        ['invoice.paid', (sub) => ({ id: `in_test_${sub}`, object: 'invoice', subscription: sub }), 'active'],
        ['customer.subscription.updated', (sub) => subscriptionPayload(sub), 'active'],
        ['customer.subscription.deleted', (sub) => subscriptionPayload(sub), 'canceled'],
    ];
    for (const [index, [type, payloadFor, status]] of cases.entries()) {
        const sub = `sub_test_type_${index}`;
        stripeHas(sub, { userId: LEARNER, status });
        const res = await send(makeEvent(`evt_test_type_${index}`, type, payloadFor(sub)));
        assert.equal(res.status, 200, type);
        assert.equal((await row(sub))?.status, status, `${type} stores the fetched subscription`);
    }
}));

test('the stored state is the fetched subscription, not the event payload', { skip }, () => withApp(async ({ send, row }) => {
    stripeHas('sub_test_fetched', { userId: LEARNER, status: 'past_due' });
    await send(makeEvent('evt_test_payload', 'customer.subscription.updated', subscriptionPayload('sub_test_fetched', 'active')));
    assert.equal((await row('sub_test_fetched')).status, 'past_due');
}));

test('a checkout that is not a subscription, and an unhandled event, are answered and change nothing', { skip }, () => withApp(async ({ send, recorded, subscriptionCount }) => {
    const payment = await send(makeEvent('evt_test_payment', 'checkout.session.completed', checkoutSession(null, String(LEARNER), 'payment')));
    assert.equal(payment.status, 200);
    const other = await send(makeEvent('evt_test_other', 'invoice.created', invoiceFor('sub_test_unhandled')));
    assert.equal(other.status, 200);
    assert.deepEqual(fakeStripe.retrieved, []);
    assert.equal(await subscriptionCount(), 0);
    assert.equal(await recorded('evt_test_payment'), false);
    assert.equal(await recorded('evt_test_other'), false);
}));

test('a redelivered event changes nothing', { skip }, () => withApp(async ({ send, row, pool }) => {
    stripeHas('sub_test_dup', { userId: LEARNER, status: 'active' });
    const event = makeEvent('evt_test_dup', 'invoice.paid', invoiceFor('sub_test_dup'));
    assert.equal((await send(event)).status, 200);
    assert.equal((await row('sub_test_dup')).status, 'active');

    // Stripe's state moves on, and the same event arrives again.
    stripeHas('sub_test_dup', { userId: LEARNER, status: 'past_due' });
    const again = await send(event);
    assert.equal(again.status, 200);
    assert.deepEqual(fakeStripe.retrieved, ['sub_test_dup'], 'the redelivery fetches nothing');
    assert.equal((await row('sub_test_dup')).status, 'active', 'and writes nothing');
    const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM stripe_events WHERE id = $1', ['evt_test_dup']);
    assert.equal(rows[0].n, 1);

    // A new event for the subscription still applies.
    assert.equal((await send(makeEvent('evt_test_dup_next', 'invoice.payment_failed', invoiceFor('sub_test_dup')))).status, 200);
    assert.equal((await row('sub_test_dup')).status, 'past_due');
}));

test('an older event delivered after a newer one cannot put back the older state', { skip }, () => withApp(async ({ send, row, plan }) => {
    const created = nowSeconds();
    stripeHas('sub_test_order', { userId: LEARNER, status: 'canceled' });
    // The cancellation arrives first; the renewal that preceded it arrives late.
    assert.equal((await send(makeEvent('evt_test_newer', 'customer.subscription.deleted', subscriptionPayload('sub_test_order', 'canceled'), created))).status, 200);
    assert.equal((await send(makeEvent('evt_test_older', 'customer.subscription.updated', subscriptionPayload('sub_test_order', 'active'), created - 60))).status, 200);
    assert.equal((await send(makeEvent('evt_test_older_invoice', 'invoice.paid', invoiceFor('sub_test_order'), created - 60))).status, 200);
    assert.equal((await row('sub_test_order')).status, 'canceled');
    assert.equal(await plan(), 'free');
}));

test('an event that arrives before the user\'s record is saved is answered with an error and applied on retry', { skip }, () => withApp(async ({ send, row, recorded, pool }) => {
    stripeHas('sub_test_early', { userId: NOT_YET_SAVED, status: 'active' });
    const event = makeEvent('evt_test_early', 'checkout.session.completed', checkoutSession('sub_test_early', String(NOT_YET_SAVED)));
    const first = await send(event);
    assert.equal(first.status, 500, 'an error status, so Stripe delivers it again');
    assert.equal(await row('sub_test_early'), undefined);
    assert.equal(await recorded('evt_test_early'), false, 'the event is not marked processed');

    await pool.query("INSERT INTO users (id, azure_oid) VALUES ($1, 'dbtest-stripe-late')", [NOT_YET_SAVED]);
    const retry = await send(event);
    assert.equal(retry.status, 200);
    assert.equal((await row('sub_test_early')).user_id, NOT_YET_SAVED);
    assert.equal(await recorded('evt_test_early'), true);
    assert.equal(await isSubscribed(pool, NOT_YET_SAVED), true);
}));

test('when the fetch from Stripe fails nothing is written, the error is logged without its message, and the retry applies', { skip }, () => withApp(async ({ send, row, recorded }) => {
    stripeHas('sub_test_fetch', { userId: LEARNER, status: 'active' });
    const RealStripe = require('stripe');
    fakeStripe.retrieve = async () => {
        throw new RealStripe.errors.StripeAPIError({ message: 'upstream detail MASKED', statusCode: 500, requestId: 'req_test_fetch' });
    };
    const event = makeEvent('evt_test_fetch', 'customer.subscription.updated', subscriptionPayload('sub_test_fetch'));
    let res;
    const lines = await captureConsole(async () => { res = await send(event); });
    assert.equal(res.status, 500);
    assert.equal(await row('sub_test_fetch'), undefined);
    assert.equal(await recorded('evt_test_fetch'), false);
    assert.ok(lines.some((line) => line.includes('req_test_fetch')), 'the failure is logged');
    assert.ok(!lines.join('\n').includes('MASKED'), 'without the error\'s message');

    fakeStripe.retrieve = defaultRetrieve;
    assert.equal((await send(event)).status, 200);
    assert.equal((await row('sub_test_fetch')).status, 'active');
}));

test('a subscription cancelled at period end keeps the plan until the period ends', { skip }, () => withApp(async ({ send, row, plan, pool }) => {
    const periodEnd = nowSeconds() + 10 * 86400;
    stripeHas('sub_test_period', { userId: LEARNER, status: 'active', cancelAtPeriodEnd: true, periodEnd });
    assert.equal((await send(makeEvent('evt_test_period', 'customer.subscription.updated', subscriptionPayload('sub_test_period')))).status, 200);
    assert.equal((await row('sub_test_period')).cancel_at_period_end, true);
    assert.equal(await plan(), 'subscribed', 'paid up to the end of the period');

    // Once the period has ended the plan ends, even before Stripe's deletion event arrives.
    await pool.query("UPDATE stripe_subscriptions SET current_period_end = NOW() - INTERVAL '1 minute' WHERE id = 'sub_test_period'");
    assert.equal(await plan(), 'free');

    // And the deletion event, when it comes, records the end.
    stripeHas('sub_test_period', { userId: LEARNER, status: 'canceled', cancelAtPeriodEnd: true, periodEnd: nowSeconds() - 60 });
    assert.equal((await send(makeEvent('evt_test_period_end', 'customer.subscription.deleted', subscriptionPayload('sub_test_period', 'canceled')))).status, 200);
    assert.equal((await row('sub_test_period')).status, 'canceled');
    assert.equal(await plan(), 'free');
}));

test('a cancellation scheduled with cancel_at ends the plan at that time', { skip }, () => withApp(async ({ send, row, plan }) => {
    const cancelAt = nowSeconds() + 5 * 86400;
    stripeHas('sub_test_cancel_at', { userId: LEARNER, status: 'active', cancelAt });
    assert.equal((await send(makeEvent('evt_test_cancel_at', 'customer.subscription.updated', subscriptionPayload('sub_test_cancel_at')))).status, 200);
    assert.equal((await row('sub_test_cancel_at')).cancel_at, String(cancelAt));
    assert.equal((await row('sub_test_cancel_at')).cancel_at_period_end, false);
    assert.equal(await plan(), 'subscribed');

    stripeHas('sub_test_cancel_at', { userId: LEARNER, status: 'active', cancelAt: nowSeconds() - 60 });
    assert.equal((await send(makeEvent('evt_test_cancel_at_2', 'customer.subscription.updated', subscriptionPayload('sub_test_cancel_at')))).status, 200);
    assert.equal(await plan(), 'free', 'past its cancel_at, a subscription Stripe still reports as active gives no plan');
}));

test('a subscription without a user reference, or with references that disagree, is not applied', { skip }, () => withApp(async ({ send, recorded, subscriptionCount }) => {
    const cases = [
        // [event id, the subscription's user metadata, the event]
        ['evt_test_foreign', undefined, (sub) => makeEvent('evt_test_foreign', 'customer.subscription.updated', subscriptionPayload(sub))],
        ['evt_test_mismatch', LEARNER, (sub) => makeEvent('evt_test_mismatch', 'checkout.session.completed', checkoutSession(sub, String(OTHER)))],
        ['evt_test_bad_session', LEARNER, (sub) => makeEvent('evt_test_bad_session', 'checkout.session.completed', checkoutSession(sub, 'not-a-user-id'))],
        ['evt_test_garbled', 'not-a-user-id', (sub) => makeEvent('evt_test_garbled', 'customer.subscription.updated', subscriptionPayload(sub))],
        // One past the largest users.id.
        ['evt_test_too_large', '2147483648', (sub) => makeEvent('evt_test_too_large', 'customer.subscription.updated', subscriptionPayload(sub))],
        // Not users.id values, though a number parser would read them as one.
        ['evt_test_zero', '0', (sub) => makeEvent('evt_test_zero', 'customer.subscription.updated', subscriptionPayload(sub))],
        ['evt_test_zero_padded', `0${LEARNER}`, (sub) => makeEvent('evt_test_zero_padded', 'customer.subscription.updated', subscriptionPayload(sub))],
        // Empty metadata is no reference.
        ['evt_test_empty', '', (sub) => makeEvent('evt_test_empty', 'customer.subscription.updated', subscriptionPayload(sub))],
    ];
    for (const [eventId, userId, eventFor] of cases) {
        const sub = `sub_${eventId}`;
        stripeHas(sub, { userId });
        const res = await send(eventFor(sub));
        assert.equal(res.status, 200, `${eventId}: answered, since no retry could change it`);
        assert.equal(await recorded(eventId), false, eventId);
    }
    assert.equal(await subscriptionCount(), 0);
}));

test('the largest users.id is a valid reference', { skip }, () => withApp(async ({ send, row }) => {
    stripeHas('sub_test_max_id', { userId: '2147483647' });
    const res = await send(makeEvent('evt_test_max_id', 'customer.subscription.updated', subscriptionPayload('sub_test_max_id')));
    assert.equal(res.status, 500, 'matched to a user whose record does not exist, so Stripe retries');
    assert.equal(await row('sub_test_max_id'), undefined);
}));

test('a checkout session\'s reference alone does not match a subscription', { skip }, () => withApp(async ({ send, recorded, subscriptionCount }) => {
    stripeHas('sub_test_session_only', { status: 'active' });
    const res = await send(makeEvent('evt_test_session_only', 'checkout.session.completed', checkoutSession('sub_test_session_only', String(OTHER))));
    assert.equal(res.status, 200);
    assert.equal(await subscriptionCount(), 0);
    assert.equal(await recorded('evt_test_session_only'), false);
}));

test('a stored subscription whose metadata is gone is matched to its stored user', { skip }, () => withApp(async ({ send, row }) => {
    stripeHas('sub_test_stored', { userId: LEARNER, status: 'active' });
    assert.equal((await send(makeEvent('evt_test_stored_1', 'customer.subscription.updated', subscriptionPayload('sub_test_stored')))).status, 200);

    stripeHas('sub_test_stored', { status: 'past_due' });
    assert.equal((await send(makeEvent('evt_test_stored_2', 'invoice.payment_failed', invoiceFor('sub_test_stored')))).status, 200);
    assert.deepEqual([(await row('sub_test_stored')).user_id, (await row('sub_test_stored')).status], [LEARNER, 'past_due']);

    // A session reference that agrees with the stored user is accepted; one that does not is a mismatch.
    stripeHas('sub_test_stored', { status: 'active' });
    assert.equal((await send(makeEvent('evt_test_stored_3', 'checkout.session.completed', checkoutSession('sub_test_stored', String(LEARNER))))).status, 200);
    assert.equal((await row('sub_test_stored')).status, 'active');
    stripeHas('sub_test_stored', { status: 'canceled' });
    assert.equal((await send(makeEvent('evt_test_stored_4', 'checkout.session.completed', checkoutSession('sub_test_stored', String(OTHER))))).status, 200);
    assert.equal((await row('sub_test_stored')).status, 'active', 'the mismatched event changed nothing');
}));

test('a stored subscription is not moved to another user, or matched by metadata that is not a user id', { skip }, () => withApp(async ({ send, row, recorded, plan }) => {
    stripeHas('sub_test_owner', { userId: LEARNER, status: 'active' });
    assert.equal((await send(makeEvent('evt_test_owner_1', 'customer.subscription.updated', subscriptionPayload('sub_test_owner')))).status, 200);

    stripeHas('sub_test_owner', { userId: OTHER, status: 'past_due' });
    assert.equal((await send(makeEvent('evt_test_owner_2', 'customer.subscription.updated', subscriptionPayload('sub_test_owner')))).status, 200);
    stripeHas('sub_test_owner', { userId: 'not-a-user-id', status: 'past_due' });
    assert.equal((await send(makeEvent('evt_test_owner_3', 'customer.subscription.updated', subscriptionPayload('sub_test_owner')))).status, 200);

    assert.deepEqual([(await row('sub_test_owner')).user_id, (await row('sub_test_owner')).status], [LEARNER, 'active'], 'the stored row is unchanged');
    assert.equal(await recorded('evt_test_owner_2'), false);
    assert.equal(await recorded('evt_test_owner_3'), false);
    assert.equal(await plan('dbtest-stripe-other'), 'free');
}));

// Every combination of: the user already stored for the subscription; the user in its
// metadata; and, on a checkout event, the session's reference. The expected outcome is the
// rule as documented in functions/stripeSubscriptions.js, written out again here.
test('which user an event is applied to, for every combination of stored user, metadata and session reference', { skip }, () => withApp(async ({ send, row, recorded }) => {
    const A = String(LEARNER);
    const B = String(OTHER);
    const INVALID = `0${LEARNER}`;
    const ABSENT = undefined;
    const EMPTY = '';
    const label = (value) => ({ [A]: 'A', [B]: 'B', [INVALID]: 'invalid', [EMPTY]: 'empty' }[value] ?? 'absent');

    const expectedUser = (stored, metadata, session) => {
        if (metadata === INVALID) return null;
        const fromMetadata = metadata === A || metadata === B ? metadata : null;
        const user = fromMetadata ?? stored;
        if (user === null) return null;
        if (stored !== null && user !== stored) return null;
        if (session !== ABSENT && session !== EMPTY && session !== user) return null;
        return user;
    };

    let cell = 0;
    for (const stored of [null, A]) {
        for (const metadata of [ABSENT, A, B, INVALID, EMPTY]) {
            for (const session of [ABSENT, A, B, INVALID, EMPTY]) {
                cell += 1;
                const name = `stored ${stored === null ? 'none' : 'A'}, metadata ${label(metadata)}, session ${label(session)}`;
                const sub = `sub_test_cell_${cell}`;
                if (stored !== null) {
                    stripeHas(sub, { userId: stored, status: 'active' });
                    assert.equal((await send(makeEvent(`evt_test_cell_${cell}_stored`, 'customer.subscription.updated', subscriptionPayload(sub)))).status, 200);
                }
                stripeHas(sub, { userId: metadata, status: 'past_due' });
                const eventId = `evt_test_cell_${cell}`;
                const event = session === ABSENT
                    ? makeEvent(eventId, 'customer.subscription.updated', subscriptionPayload(sub))
                    : makeEvent(eventId, 'checkout.session.completed', checkoutSession(sub, session));
                assert.equal((await send(event)).status, 200, name);

                const expected = expectedUser(stored, metadata, session);
                const stateAfter = await row(sub);
                if (expected === null) {
                    assert.equal(await recorded(eventId), false, `${name}: not applied`);
                    assert.deepEqual(stateAfter && [stateAfter.user_id, stateAfter.status], stored === null ? undefined : [LEARNER, 'active'], `${name}: unchanged`);
                } else {
                    assert.equal(await recorded(eventId), true, `${name}: applied`);
                    assert.deepEqual([stateAfter.user_id, stateAfter.status], [Number(expected), 'past_due'], name);
                }
            }
        }
    }
    assert.equal(cell, 50);
}));

test('a checkout event whose session reference disagrees with the metadata is not applied, and the subscription\'s other events still are', { skip }, () => withApp(async ({ send, row, recorded }) => {
    stripeHas('sub_test_cross_check', { userId: LEARNER, status: 'active' });
    const checkout = await send(makeEvent('evt_test_cross_check_1', 'checkout.session.completed', checkoutSession('sub_test_cross_check', String(OTHER))));
    assert.equal(checkout.status, 200);
    assert.equal(await recorded('evt_test_cross_check_1'), false);
    assert.equal(await row('sub_test_cross_check'), undefined);

    // The same subscription's invoice carries no session reference: the metadata decides.
    assert.equal((await send(makeEvent('evt_test_cross_check_2', 'invoice.paid', invoiceFor('sub_test_cross_check')))).status, 200);
    assert.equal((await row('sub_test_cross_check')).user_id, LEARNER);
}));

test('a subscription whose items end on different dates is stored with the latest end', { skip }, () => withApp(async ({ send, row }) => {
    const earlier = nowSeconds() + 5 * 86400;
    const later = nowSeconds() + 40 * 86400;
    stripeHas('sub_test_two_items', { userId: LEARNER, periodEnds: [earlier, later] });
    assert.equal((await send(makeEvent('evt_test_two_items', 'customer.subscription.updated', subscriptionPayload('sub_test_two_items')))).status, 200);
    assert.equal((await row('sub_test_two_items')).current_period_end, String(later));
}));

test('a user who holds a subscription row cannot be deleted', { skip }, () => withApp(async ({ send, pool, row }) => {
    stripeHas('sub_test_restrict', { userId: LEARNER });
    assert.equal((await send(makeEvent('evt_test_restrict', 'customer.subscription.updated', subscriptionPayload('sub_test_restrict')))).status, 200);
    await pool.query('SAVEPOINT delete_user');
    await assert.rejects(pool.query('DELETE FROM users WHERE id = $1', [LEARNER]), { code: '23503' });
    await pool.query('ROLLBACK TO SAVEPOINT delete_user');
    assert.equal((await row('sub_test_restrict')).user_id, LEARNER);
}));

test('isSubscribed holds only for an active or trialing subscription whose period has not ended', { skip }, () => withApp(async ({ pool }) => {
    const insert = (id, user, status, periodEnd = "NOW() + INTERVAL '1 day'", cancelAt = 'NULL') => pool.query(
        `INSERT INTO stripe_subscriptions (id, user_id, stripe_customer_id, status, current_period_end, cancel_at)
         VALUES ($1, $2, 'cus_test_status', $3, ${periodEnd}, ${cancelAt})`, [id, user, status]);
    const clear = () => pool.query('DELETE FROM stripe_subscriptions WHERE user_id = ANY($1)', [[LEARNER, OTHER]]);

    const statuses = ['incomplete', 'incomplete_expired', 'trialing', 'active', 'past_due', 'canceled', 'unpaid', 'paused'];
    for (const status of statuses) {
        await insert(`sub_test_status_${status}`, LEARNER, status);
        assert.equal(await isSubscribed(pool, LEARNER), ENTITLED_STATUSES.includes(status), status);
        await clear();
    }
    assert.deepEqual([...ENTITLED_STATUSES].sort(), ['active', 'trialing']);

    await insert('sub_test_ended', LEARNER, 'active', "NOW() - INTERVAL '1 second'");
    assert.equal(await isSubscribed(pool, LEARNER), false, 'period ended');
    await clear();
    await insert('sub_test_no_period', LEARNER, 'active', 'NULL');
    assert.equal(await isSubscribed(pool, LEARNER), false, 'no period recorded');
    await clear();
    await insert('sub_test_cancelled_at', LEARNER, 'active', "NOW() + INTERVAL '1 day'", "NOW() - INTERVAL '1 second'");
    assert.equal(await isSubscribed(pool, LEARNER), false, 'cancel_at passed');
    await clear();

    await insert('sub_test_old', LEARNER, 'canceled');
    await insert('sub_test_new', LEARNER, 'active');
    assert.equal(await isSubscribed(pool, LEARNER), true, 'one current subscription among several is enough');
    assert.equal(await isSubscribed(pool, OTHER), false, 'another user\'s subscription does not count');
}));

// Two events for one subscription at once need two real connections, which a rolled-back
// transaction cannot give, so this test commits its rows and removes them afterwards.
const CONCURRENT_USER = 910001;
const CONCURRENT_SUB = 'sub_test_concurrent';
const CONCURRENT_EVENTS = ['evt_test_concurrent_1', 'evt_test_concurrent_2'];

test('two events for one subscription processed at once store the state fetched last', { skip }, async () => {
    const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 4 });
    const cleanUp = async () => {
        await pool.query('DELETE FROM stripe_events WHERE id = ANY($1)', [CONCURRENT_EVENTS]);
        await pool.query('DELETE FROM stripe_subscriptions WHERE id = $1', [CONCURRENT_SUB]);
        await pool.query('DELETE FROM users WHERE id = $1', [CONCURRENT_USER]);
    };
    try {
        await cleanUp();
        await pool.query("INSERT INTO users (id, azure_oid) VALUES ($1, 'dbtest-stripe-concurrent')", [CONCURRENT_USER]);

        // The first event's fetch is held open until the second event has had its chance
        // to run; by then Stripe's state has moved on, and the second fetch sees it.
        let fetches = 0;
        let releaseFirstFetch;
        const firstFetchHeld = new Promise((resolve) => { releaseFirstFetch = resolve; });
        let firstFetchStarted;
        const firstFetchBegan = new Promise((resolve) => { firstFetchStarted = resolve; });
        const stripe = {
            subscriptions: {
                retrieve: async (id) => {
                    fetches += 1;
                    if (fetches === 1) {
                        firstFetchStarted();
                        await firstFetchHeld;
                        return makeSubscription(id, { userId: CONCURRENT_USER, status: 'active' });
                    }
                    return makeSubscription(id, { userId: CONCURRENT_USER, status: 'canceled' });
                },
            },
        };

        const first = applyStripeEvent(pool, stripe, makeEvent(CONCURRENT_EVENTS[0], 'invoice.paid', invoiceFor(CONCURRENT_SUB)));
        await firstFetchBegan;
        const second = applyStripeEvent(pool, stripe, makeEvent(CONCURRENT_EVENTS[1], 'customer.subscription.deleted', subscriptionPayload(CONCURRENT_SUB, 'canceled')));
        let secondSettled = false;
        second.then(() => { secondSettled = true; }, () => { secondSettled = true; });

        // Wait until the second event is queued behind the first, or has finished without waiting.
        let secondWaited = false;
        for (const deadline = Date.now() + 5000; !secondSettled && Date.now() < deadline;) {
            const { rows } = await pool.query(
                "SELECT COUNT(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND classid = $1::oid AND objsubid = 2 AND NOT granted",
                [SUBSCRIPTION_LOCK_KEY]);
            if (rows[0].n > 0) { secondWaited = true; break; }
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        releaseFirstFetch();
        const outcomes = await Promise.all([first, second]);

        assert.deepEqual(outcomes.map((o) => o.result), ['applied', 'applied']);
        const { rows } = await pool.query('SELECT status FROM stripe_subscriptions WHERE id = $1', [CONCURRENT_SUB]);
        assert.equal(rows[0].status, 'canceled', 'the state fetched last is the state stored');
        assert.ok(secondWaited, 'the second event waited for the first to finish');
        assert.equal(fetches, 2);
    } finally {
        await cleanUp();
        await pool.end();
    }
});

// The next two tests also need real connections, and commit rows they remove afterwards.

const settle = (promise) => promise.then((value) => ({ value }), (error) => ({ error }));
const within = (promise, ms, what) => Promise.race([promise, new Promise((_resolve, reject) => {
    setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms).unref();
})]);

test('an event that waits on a lock gives up after lock_timeout, writes nothing and releases its connection', { skip, timeout: 60_000 }, async () => {
    const LOCKED_SUB = 'sub_test_lock_held';
    const EVENTS = ['evt_test_lock_waits', 'evt_test_lock_redelivered'];
    const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 4 });
    const holders = [];
    const cleanUp = async () => {
        await pool.query('DELETE FROM stripe_events WHERE id = ANY($1)', [EVENTS]);
        await pool.query("DELETE FROM stripe_subscriptions WHERE id LIKE 'sub_test_lock_%'");
    };
    let fetches = 0;
    const stripe = { subscriptions: { retrieve: async (id) => { fetches += 1; return makeSubscription(id, { userId: LEARNER }); } } };
    try {
        await cleanUp();
        // One connection holds the subscription's lock; another has claimed an event id and
        // not committed, as a delivery still in progress would.
        for (const sql of [
            ['SELECT pg_advisory_xact_lock($1, hashtext($2))', [SUBSCRIPTION_LOCK_KEY, LOCKED_SUB]],
            ["INSERT INTO stripe_events (id, type) VALUES ($1, 'invoice.paid')", [EVENTS[1]]],
        ]) {
            const holder = await pool.connect();
            holders.push(holder);
            await holder.query('BEGIN');
            await holder.query(...sql);
        }

        const start = Date.now();
        const outcomes = await within(Promise.all([
            settle(applyStripeEvent(pool, stripe, makeEvent(EVENTS[0], 'customer.subscription.updated', subscriptionPayload(LOCKED_SUB)))),
            settle(applyStripeEvent(pool, stripe, makeEvent(EVENTS[1], 'invoice.paid', invoiceFor('sub_test_lock_other')))),
        ]), 20_000, 'the waiting events');
        const elapsed = Date.now() - start;

        for (const outcome of outcomes) assert.equal(outcome.error?.code, '55P03', `lock_not_available: ${outcome.error?.message ?? 'applied'}`);
        assert.ok(elapsed >= 9_500 && elapsed < 13_000, `gave up after ${elapsed} ms`);
        assert.equal(fetches, 0, 'neither event reached the fetch');
        assert.equal(pool.idleCount, pool.totalCount - holders.length, 'both events released their connections');
    } finally {
        for (const holder of holders) {
            await holder.query('ROLLBACK').catch(() => {});
            holder.release();
        }
        await cleanUp();
        const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM stripe_events WHERE id = ANY($1)', [EVENTS]);
        await pool.end();
        assert.equal(rows[0].n, 0, 'no event id was recorded');
    }
});

test('while events wait on Stripe the app\'s own pool stays free, and each event is applied or answered 500', { skip, timeout: 90_000 }, async () => {
    const LOAD_USER = 910002;
    const ONE_SUB = 'sub_test_load_one';
    const SPREAD = Array.from({ length: 6 }, (_, i) => `sub_test_load_spread_${i}`);
    const spreadIds = SPREAD.map((_, i) => `evt_test_load_spread_${i}`);
    const oneIds = SPREAD.map((_, i) => `evt_test_load_one_${i}`);
    // The app's pool and the webhook's, with server.js's numbers.
    const settings = { connectionString: process.env.TEST_DATABASE_URL, max: 10, idleTimeoutMillis: 600000, connectionTimeoutMillis: 5000 };
    const appPool = new Pool(settings);
    const webhookPool = createStripeWebhookPool(settings);
    const cleanUp = async () => {
        await appPool.query('DELETE FROM stripe_events WHERE id = ANY($1)', [[...spreadIds, ...oneIds]]);
        await appPool.query("DELETE FROM stripe_subscriptions WHERE id LIKE 'sub_test_load_%'");
        await appPool.query('DELETE FROM users WHERE id = $1', [LOAD_USER]);
    };
    const app = express();
    app.use('/api/stripe/webhook', stripeWebhook(() => webhookPool));
    const server = await listen(app);

    // Delivers `events` at once and, meanwhile, asks the app's pool for a row at each of `probeTimes`.
    const burst = async (events, probeTimes) => {
        const deliveries = withStripeEnv(() => Promise.all(events.map((event) => deliver(server.port, event))));
        const probes = await Promise.all(probeTimes.map((at) => new Promise((resolve) => setTimeout(async () => {
            const asked = Date.now();
            const outcome = await settle(appPool.query('SELECT 1 AS ok'));
            resolve({ at, ms: Date.now() - asked, ok: outcome.value?.rows[0].ok === 1 });
        }, at))));
        const answers = await within(deliveries, 40_000, 'the deliveries');
        for (const { at, ms, ok } of probes) assert.ok(ok && ms < 1_000, `the app's query at ${at} ms took ${ms} ms (ok: ${ok})`);
        const statuses = answers.map(({ status }) => status);
        for (const [i, status] of statuses.entries()) {
            assert.ok(status === 200 || status === 500, `answered ${status}`);
            const { rowCount } = await appPool.query('SELECT 1 FROM stripe_events WHERE id = $1', [events[i].id]);
            assert.equal(rowCount, status === 200 ? 1 : 0, `${events[i].id} answered ${status}: recorded only if applied`);
        }
        return statuses;
    };

    try {
        await cleanUp();
        await appPool.query("INSERT INTO users (id, azure_oid) VALUES ($1, 'dbtest-stripe-load')", [LOAD_USER]);

        // Events for six subscriptions whose fetch never answers: each one that gets a
        // webhook connection holds it to the deadline.
        fakeStripe.retrieve = () => new Promise(() => {});
        const spread = await burst(
            SPREAD.map((sub, i) => makeEvent(spreadIds[i], 'customer.subscription.updated', subscriptionPayload(sub))),
            [50, 2_000, 4_000]);
        assert.deepEqual(spread, SPREAD.map(() => 500));

        // Six events for one subscription whose fetch takes 3 s: one holds the lock while the
        // next waits on it, each on a webhook connection.
        fakeStripe.retrieve = (id) => new Promise((resolve) => setTimeout(() => resolve(makeSubscription(id, { userId: LOAD_USER })), 3_000));
        const one = await burst(
            oneIds.map((id) => makeEvent(id, 'invoice.paid', invoiceFor(ONE_SUB))),
            [50, 2_000, 4_000, 6_000]);
        assert.ok(one.includes(200), JSON.stringify(one));

        const { rows } = await appPool.query("SELECT id, user_id FROM stripe_subscriptions WHERE id LIKE 'sub_test_load_%'");
        assert.deepEqual(rows, [{ id: ONE_SUB, user_id: LOAD_USER }]);
        assert.equal(webhookPool.waitingCount, 0);
        assert.ok(webhookPool.totalCount <= 2, `the webhook opened ${webhookPool.totalCount} connections`);
    } finally {
        fakeStripe.retrieve = defaultRetrieve;
        await server.close();
        await cleanUp();
        await Promise.all([appPool.end(), webhookPool.end()]);
    }
});
