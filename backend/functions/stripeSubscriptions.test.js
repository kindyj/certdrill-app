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
