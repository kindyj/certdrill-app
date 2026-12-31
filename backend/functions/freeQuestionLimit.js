// freeQuestionLimit.js — how many questions a free user is served per UTC day.
//
// Applies only while PAYWALL_ENABLED is on (./paywallSwitch.js). While it is off,
// isLimited() answers false without a query, and nothing here is counted or written.
//
// WHAT IS COUNTED. Distinct questions sent to the user since 00:00 UTC, one
// daily_question_serves row each. The study routes answer with a list, and every
// question in it carries its answer, so every question in the list counts when the list
// is sent, answered or not. A question already served today is served again without
// counting again: a page reload, or a failed question coming back, uses nothing.
//
// WHO HAS NO LIMIT. The admin and beta_tester roles (user_roles), and subscribers
// (isSubscribed). Nothing is recorded for them.
//
// WHEN A LOOKUP FAILS. isLimited() throws and the route answers its usual 500. The
// caller is not known to be free, so they are not told to upgrade, and not known to be
// exempt, so they are not served without a limit. Roles are read first, so an admin or a
// beta tester does not depend on the subscription lookup.
//
// THE CLAIM. A route claims the questions it is about to send, then sends only what the
// claim allows. The claim counts and records in one transaction that holds a lock on the
// user, so requests that arrive together cannot be allowed more than the limit between
// them. The day is the UTC date by the database's clock, for the count, the rows and the
// reset time alike.

const { isPaywallEnabled } = require('./paywallSwitch');
const { isSubscribed } = require('./stripeSubscriptions');
const { listenForClientErrors } = require('./clientErrorListener');

const FREE_DAILY_QUESTION_LIMIT = 5;

const UNLIMITED_ROLES = Object.freeze(['admin', 'beta_tester']);

const HAS_UNLIMITED_ROLE_SQL = `
    SELECT EXISTS (
        SELECT 1 FROM user_roles WHERE user_id = $1 AND role = ANY($2::text[])
    ) AS unlimited`;

const UTC_TODAY = "(NOW() AT TIME ZONE 'UTC')::date";

// Always one row. NOW() is the transaction's start, so inside the claim this and the
// insert below agree on the day.
const SERVED_TODAY_SQL = `
    SELECT ARRAY(
               SELECT question_id FROM daily_question_serves
               WHERE user_id = $1 AND served_on = ${UTC_TODAY}
           ) AS served_ids,
           (${UTC_TODAY} + 1)::timestamp AT TIME ZONE 'UTC' AS resets_at`;

const RECORD_SERVES_SQL = `
    INSERT INTO daily_question_serves (user_id, served_on, question_id)
    SELECT $1, ${UTC_TODAY}, UNNEST($2::int[])`;

// pg_advisory_xact_lock(int4, int4), keyed by the user. The first key keeps these locks
// apart from the other advisory locks; CLAUDE.md lists the keys in use.
const SERVE_LOCK_KEY = 4131;
const LOCK_USER_SQL = 'SELECT pg_advisory_xact_lock($1, $2)';

// The longest a claim waits for the same user's other claims, each a few short
// statements. A wait that times out fails the request. A waiting claim holds one of the app
// pool's connections, so this stays below the pool's connectionTimeoutMillis.
const LOCK_TIMEOUT_SQL = "SET LOCAL lock_timeout = '2s'";

/** @returns {Promise<boolean>} true for an admin, a beta tester or a subscriber. */
async function isUnlimited(pool, userId) {
    const { rows } = await pool.query(HAS_UNLIMITED_ROLE_SQL, [userId, UNLIMITED_ROLES]);
    if (rows[0].unlimited === true) return true;
    return isSubscribed(pool, userId);
}

/** @returns {Promise<boolean>} true when the daily limit applies to this user now. */
async function isLimited(pool, userId) {
    if (!isPaywallEnabled()) return false;
    return !(await isUnlimited(pool, userId));
}

// The body of a 402. `resets_at` is SERVED_TODAY_SQL's.
const refusalFor = (served, today) => ({
    error: 'daily_limit_reached',
    limit: FREE_DAILY_QUESTION_LIMIT,
    served,
    resetsAt: today.resets_at.toISOString(),
});

/**
 * What a limited user has been served today. It records nothing.
 *
 * @returns {Promise<{servedIds:number[], refusal:object}|null>} null when the user has no
 *   limit. `refusal` is the 402 body for a route that will not answer this request.
 */
async function servedToday(pool, userId) {
    if (!(await isLimited(pool, userId))) return null;
    const { rows: [today] } = await pool.query(SERVED_TODAY_SQL, [userId]);
    return { servedIds: today.served_ids, refusal: refusalFor(today.served_ids.length, today) };
}

/**
 * For a route that makes a question instead of sending one. It records nothing: a new
 * question counts when a study route sends it.
 *
 * @returns {Promise<object|null>} the 402 body when the user is limited and has nothing
 *   left today, else null.
 */
async function refusalWhenUsedUp(pool, userId) {
    const today = await servedToday(pool, userId);
    return today && today.servedIds.length >= FREE_DAILY_QUESTION_LIMIT ? today.refusal : null;
}

/**
 * Records the questions a limited user is about to be sent.
 *
 * @param {number[]} candidateIds - distinct question ids the route could send, in the
 *   order it would serve them. While the day has room, the first ones not yet served
 *   today are taken.
 * @returns {Promise<{servedIds:Set<number>, refusal:object}>} every question served to
 *   the user today, this claim included: the route may send these and no others.
 *   `refusal` is the 402 body for when it then has nothing to send.
 */
async function claimServes(pool, userId, candidateIds) {
    const client = await pool.connect();
    const detachErrorListener = listenForClientErrors(client, 'free-limit');
    let claim;
    try {
        await client.query('BEGIN');
        await client.query(LOCK_TIMEOUT_SQL);
        // Its own statement, before the count: under READ COMMITTED each statement reads a
        // snapshot taken when it starts, so the count must start after the lock is held to
        // see the rows the previous holder committed.
        await client.query(LOCK_USER_SQL, [SERVE_LOCK_KEY, userId]);
        const { rows: [today] } = await client.query(SERVED_TODAY_SQL, [userId]);

        const servedIds = new Set(today.served_ids);
        const room = Math.max(0, FREE_DAILY_QUESTION_LIMIT - servedIds.size);
        const newIds = candidateIds.filter((id) => !servedIds.has(id)).slice(0, room);
        if (newIds.length) await client.query(RECORD_SERVES_SQL, [userId, newIds]);
        await client.query('COMMIT');

        for (const id of newIds) servedIds.add(id);
        claim = { servedIds, refusal: refusalFor(servedIds.size, today) };
    } catch (err) {
        // Releasing with the error discards the connection, which ends its transaction. A
        // connection that can still roll back is kept.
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
    return claim;
}

/**
 * The `paywall` field of GET /api/me. For display: the study routes decide for themselves.
 * @returns {Promise<{enabled:false}|{enabled:true, limit:number, served:number, unlimited:boolean}>}
 */
async function paywallStatus(pool, userId) {
    if (!isPaywallEnabled()) return { enabled: false };
    const [unlimited, { rows: [today] }] = await Promise.all([
        isUnlimited(pool, userId),
        pool.query(SERVED_TODAY_SQL, [userId]),
    ]);
    return { enabled: true, limit: FREE_DAILY_QUESTION_LIMIT, served: today.served_ids.length, unlimited };
}

module.exports = {
    FREE_DAILY_QUESTION_LIMIT,
    SERVE_LOCK_KEY,
    isLimited,
    servedToday,
    refusalWhenUsedUp,
    claimServes,
    paywallStatus,
};
