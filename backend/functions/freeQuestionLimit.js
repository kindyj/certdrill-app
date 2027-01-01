// freeQuestionLimit.js — how many questions a free user is served per UTC day.
//
// Applies only while PAYWALL_ENABLED is on (./paywallSwitch.js). While it is off,
// isLimited() answers false without a query, and nothing here is counted or written.
//
// WHAT IS COUNTED. Distinct questions sent to the user since 00:00 UTC, one
// daily_question_serves row each. A question carries its answer, so it counts when it is
// sent, answered or not. A question already served today is served again without counting
// again: a page reload, or a question going round again, uses nothing.
//
// WHICH QUESTION. A study route sends a limited user one question per request, or none.
// claimQuestion() chooses it, in this order:
//   1. one served today that the user has not answered today;
//   2. while the day has room, the first in study order not served today, which counts;
//   3. one served today, the one whose last answer is the longest ago.
//
// WHO HAS NO LIMIT. The admin and beta_tester roles (user_roles), and subscribers
// (isSubscribed). Nothing is recorded for them.
//
// WHEN A LOOKUP FAILS. isLimited() throws and the route answers its usual 500. The
// caller is not known to be free, so they are not told to upgrade, and not known to be
// exempt, so they are not served without a limit. Roles are read first, so an admin or a
// beta tester does not depend on the subscription lookup.
//
// THE CLAIM. The choice, the count and the record are one transaction that holds a lock on
// the user, so requests that arrive together are sent the same question, and cannot be
// allowed more than the limit between them. The day is the UTC date by the database's
// clock, for the count, the rows, the answers and the reset time alike.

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
// statements below agree on the day. The ids are in a fixed order, so that of several
// unanswered questions every claim chooses the same one.
const SERVED_TODAY_SQL = `
    SELECT ARRAY(
               SELECT question_id FROM daily_question_serves
               WHERE user_id = $1 AND served_on = ${UTC_TODAY}
               ORDER BY question_id DESC
           ) AS served_ids,
           (${UTC_TODAY} + 1)::timestamp AT TIME ZONE 'UTC' AS resets_at`;

// Which of these questions the user has answered today, the one whose last answer is the
// longest ago first. answered_at is a timestamp without time zone holding UTC.
const ANSWERED_TODAY_SQL = `
    SELECT question_id FROM user_answers
    WHERE user_id = $1 AND question_id = ANY($2::int[]) AND answered_at >= ${UTC_TODAY}
    GROUP BY question_id
    ORDER BY MAX(answered_at)`;

const RECORD_SERVE_SQL = `
    INSERT INTO daily_question_serves (user_id, served_on, question_id)
    VALUES ($1, ${UTC_TODAY}, $2)`;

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
 * Chooses the one question a limited user is sent (WHICH QUESTION, above) and records it.
 *
 * @param {number[]} candidateIds - the ids of every question the route could send, in
 *   study order. Not a sample: a question served today that is missing here is not sent
 *   again.
 * @returns {Promise<{questionId:number|null, refusal:object|null}>} the route may send this
 *   question and no other. `refusal` is the 402 body, set when there is no question to send
 *   because the limit is reached. Both are null when the route has nothing to offer.
 */
async function claimQuestion(pool, userId, candidateIds) {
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

        const servedIds = today.served_ids;
        const { rows: answered } = await client.query(ANSWERED_TODAY_SQL, [userId, servedIds]);
        const answeredIds = answered.map((row) => row.question_id);

        const canSend = new Set(candidateIds);
        const hasRoom = servedIds.length < FREE_DAILY_QUESTION_LIMIT;
        const unanswered = servedIds.find((id) => canSend.has(id) && !answeredIds.includes(id));
        const unserved = hasRoom ? candidateIds.find((id) => !servedIds.includes(id)) : undefined;
        const answeredLongestAgo = answeredIds.find((id) => canSend.has(id));

        const questionId = unanswered ?? unserved ?? answeredLongestAgo ?? null;
        if (questionId !== null && !servedIds.includes(questionId)) {
            await client.query(RECORD_SERVE_SQL, [userId, questionId]);
        }
        await client.query('COMMIT');

        claim = {
            questionId,
            refusal: questionId === null && !hasRoom ? refusalFor(servedIds.length, today) : null,
        };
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
    claimQuestion,
    paywallStatus,
};
