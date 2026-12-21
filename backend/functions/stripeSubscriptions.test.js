const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

// applyStripeEvent's handling of its database client: the order of its statements, and the
// 'error' listener on the checked-out client. Its SQL runs against PostgreSQL in
// ../routes/stripeWebhook.db.test.js; these use a client that records what it is sent.

const { applyStripeEvent } = require('./stripeSubscriptions');
const { makeEvent, makeSubscription } = require('../routes/stripeWebhook.testutil');

const SUB = 'sub_test_unit';

// A client that answers each statement applyStripeEvent sends, and records it. Once `dead`
// is set every statement fails, as on a connection that has dropped.
function fakeClient() {
    const client = Object.assign(new EventEmitter(), {
        log: [],
        dead: false,
        released: [],
        async query(text) {
            const sql = text.replace(/\s+/g, ' ').trim();
            client.log.push(sql);
            if (client.dead) throw new Error('Connection terminated unexpectedly');
            if (sql.startsWith('INSERT INTO stripe_events')) return { rowCount: 1, rows: [{ id: 'evt' }] };
            if (sql.startsWith('SELECT user_id FROM stripe_subscriptions')) return { rowCount: 0, rows: [] };
            return { rowCount: 1, rows: [] };
        },
        release(err) { client.released.push(err); },
    });
    return client;
}

const event = () => makeEvent('evt_test_unit', 'customer.subscription.updated', { id: SUB, object: 'subscription' });

function stripeThat(onRetrieve) {
    return { subscriptions: { retrieve: async (id) => { await onRetrieve(); return makeSubscription(id, { userId: 7 }); } } };
}

test('the lock wait is bounded: lock_timeout is set after BEGIN and before the claim and the lock', async () => {
    const client = fakeClient();
    await applyStripeEvent({ connect: async () => client }, stripeThat(() => client.log.push('FETCH')), event());

    const at = (pattern) => client.log.findIndex((sql) => pattern.test(sql));
    const order = [/^BEGIN$/, /^SET LOCAL lock_timeout = '10s'$/, /^INSERT INTO stripe_events/, /pg_advisory_xact_lock/,
        /^FETCH$/, /^INSERT INTO stripe_subscriptions/, /^COMMIT$/].map(at);
    assert.ok(order.every((index) => index >= 0), `every step ran: ${JSON.stringify(client.log)}`);
    assert.deepEqual(order, [...order].sort((a, b) => a - b), `in order: ${JSON.stringify(client.log)}`);
    assert.deepEqual(client.released, [undefined], 'released healthy');
});

test('an error event on the client while it is held is handled, and the listener is removed afterwards', async () => {
    const client = fakeClient();
    let listenersDuringFetch;
    await applyStripeEvent({ connect: async () => client }, stripeThat(() => {
        listenersDuringFetch = client.listenerCount('error');
        // An EventEmitter with no 'error' listener throws this; a handled one does not.
        assert.doesNotThrow(() => client.emit('error', new Error('connection reset')));
    }), event());
    assert.equal(listenersDuringFetch, 1);
    assert.equal(client.listenerCount('error'), 0);
});

test('when the connection drops during the fetch the event fails and the client is discarded', async () => {
    const client = fakeClient();
    await assert.rejects(applyStripeEvent({ connect: async () => client }, stripeThat(() => {
        client.emit('error', new Error('connection reset'));
        client.dead = true;
    }), event()), /Connection terminated/);
    assert.equal(client.released.length, 1);
    assert.ok(client.released[0] instanceof Error, 'released with the error, so the pool discards it');
    assert.equal(client.listenerCount('error'), 0);
});

// ----------------------------------------------------------------------------------------
// The deadline on the fetch from Stripe.

const { STRIPE_FETCH_DEADLINE_MS } = require('./stripeSubscriptions');

// Lets pending promise callbacks run. setImmediate is not one of the mocked timers.
const flush = async () => { for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

function track(promise) {
    const state = { status: 'pending', error: undefined };
    promise.then(() => { state.status = 'fulfilled'; }, (err) => { state.status = 'rejected'; state.error = err; });
    return state;
}

// A Stripe whose fetch is in the test's hands: it never settles unless the test settles it.
function heldStripe() {
    const held = {};
    held.started = new Promise((resolve) => { held.markStarted = resolve; });
    held.stripe = {
        subscriptions: {
            retrieve: () => {
                held.markStarted();
                return new Promise((resolve, reject) => { held.resolve = resolve; held.reject = reject; });
            },
        },
    };
    return held;
}

test('an event whose fetch from Stripe has not finished after 5 seconds fails, writes nothing and releases its client', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const client = fakeClient();
    const held = heldStripe();
    const outcome = track(applyStripeEvent({ connect: async () => client }, held.stripe, event()));
    await held.started;

    assert.equal(STRIPE_FETCH_DEADLINE_MS, 5_000);
    t.mock.timers.tick(4_999);
    await flush();
    assert.equal(outcome.status, 'pending', 'still waiting just before the deadline');

    t.mock.timers.tick(1);
    await flush();
    assert.equal(outcome.status, 'rejected', 'given up at the deadline');
    assert.match(outcome.error.message, /^Stripe did not answer within 5000 ms$/);
    assert.ok(!client.log.some((sql) => sql.startsWith('INSERT INTO stripe_subscriptions')), 'nothing stored');
    assert.ok(!client.log.includes('COMMIT'), 'nothing committed, so the event id is not recorded');
    assert.equal(client.log.at(-1), 'ROLLBACK');
    assert.deepEqual(client.released, [undefined], 'the client is released, healthy');
    assert.equal(client.listenerCount('error'), 0);
});

test('an answer or a failure from Stripe after the deadline changes nothing and is not an unhandled rejection', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
        for (const late of ['fails', 'answers']) {
            const client = fakeClient();
            const held = heldStripe();
            const outcome = track(applyStripeEvent({ connect: async () => client }, held.stripe, event()));
            await held.started;
            t.mock.timers.tick(STRIPE_FETCH_DEADLINE_MS);
            await flush();
            assert.equal(outcome.status, 'rejected', late);
            const sent = client.log.length;

            if (late === 'fails') held.reject(new Error('late failure'));
            else held.resolve(makeSubscription(SUB, { userId: 7 }));
            await flush();
            assert.equal(client.log.length, sent, `${late}: nothing more is sent to the database`);
            assert.equal(client.released.length, 1, late);
        }
        assert.deepEqual(unhandled, []);
    } finally {
        process.removeListener('unhandledRejection', onUnhandled);
    }
});

test('a fetch that finishes in time leaves no timer behind', async () => {
    const timers = () => process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
    const before = timers();
    const client = fakeClient();
    const outcome = await applyStripeEvent({ connect: async () => client }, stripeThat(() => {}), event());
    assert.equal(outcome.result, 'applied');
    assert.equal(timers(), before);
});
