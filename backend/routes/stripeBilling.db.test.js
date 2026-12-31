const { test } = require('node:test');
const assert = require('node:assert/strict');
const { databaseTestsSkipped, withRolledBackTransaction } = require('../functions/testDatabase.testutil');

// Which stored customer the portal opens for, on the real SQL. The routes themselves are
// tested in stripeBilling.test.js.
const { stripeCustomerOf, ENTITLED_STATUSES } = require('../functions/stripeSubscriptions');

const skip = databaseTestsSkipped();
const LEARNER = 900201;
const OTHER = 900202;

async function withSubscriptions(rows, fn) {
    await withRolledBackTransaction(async (pool) => {
        await pool.query(`INSERT INTO users (id, azure_oid) VALUES (${LEARNER}, 'dbtest-billing-learner'), (${OTHER}, 'dbtest-billing-other')`);
        for (const [id, userId, status, days] of rows) {
            await pool.query(
                `INSERT INTO stripe_subscriptions (id, user_id, stripe_customer_id, status, current_period_end)
                 VALUES ($1, $2, $3, $4, NOW() + $5 * INTERVAL '1 day')`,
                [`sub_${id}`, userId, `cus_${id}`, status, days]);
        }
        await fn(pool);
    });
}

test('a user with no stored subscription has no customer, whoever else has one', { skip }, () => withSubscriptions([
    ['other', OTHER, 'active', 30],
], async (pool) => {
    assert.equal(await stripeCustomerOf(pool, LEARNER), null);
    assert.equal(await stripeCustomerOf(pool, OTHER), 'cus_other');
}));

test('a subscription that has not ended comes before one that has, even with an earlier period end', { skip }, async () => {
    for (const ended of ['canceled', 'incomplete_expired']) {
        await withSubscriptions([
            ['a_ended', LEARNER, ended, 300],
            ['b_past_due', LEARNER, 'past_due', 5],
        ], async (pool) => assert.equal(await stripeCustomerOf(pool, LEARNER), 'cus_b_past_due', ended));
    }
});

test('a subscription in an entitled status comes before a past_due one, even with an earlier period end', { skip }, async () => {
    for (const entitled of ENTITLED_STATUSES) {
        await withSubscriptions([
            ['a_past_due', LEARNER, 'past_due', 300],
            ['b_entitled', LEARNER, entitled, 20],
        ], async (pool) => assert.equal(await stripeCustomerOf(pool, LEARNER), 'cus_b_entitled', entitled));
    }
});

test('among subscriptions alike in that, the latest period end comes first and a missing one last', { skip }, () => withSubscriptions([
    ['a_unknown', LEARNER, 'canceled', null],
    ['b_older', LEARNER, 'canceled', -60],
    ['c_newer', LEARNER, 'canceled', -5],
], async (pool) => assert.equal(await stripeCustomerOf(pool, LEARNER), 'cus_c_newer')));
