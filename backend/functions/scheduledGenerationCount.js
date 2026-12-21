// scheduledGenerationCount.js — counts and enforces the scheduled jobs' daily cap
// (SCHEDULED_GENERATION_DAILY_CAP, parsed in ./scheduledGenerationCap.js).
//
// WHAT IS COUNTED. The day's ai_usage rows whose endpoint is one of the
// SCHEDULED_SOURCES below. generateQuestion writes exactly one such row for every
// call a scheduled job makes, so the count is the number of scheduled generation
// calls since 00:00 UTC. Every question a scheduled job creates comes from one of
// those calls, so capping calls caps questions. Two consequences:
//   - a call that creates nothing (a too-similar result, a timeout) still uses its
//     slot for the day;
//   - a question soft-deleted later still counts toward the day it was made, because
//     soft-deleting a question leaves its ai_usage row alone.
// The questions table records neither when a row was created nor which path created
// it, which is why the count is taken from ai_usage.
//
// THE DAY. Midnight UTC by the database's clock. ai_usage.created_at defaults to the
// same clock, so the bound and the rows it is compared with agree on which day it
// is, including for the jobs that fire at exactly 00:00.
//
// TWO ENTRY POINTS.
//   scheduledCapStatus(pool) — a read-only check each scheduled job makes after the
//     pause check and before its isRunning latch, so a tick over the cap logs one
//     line and does nothing else.
//   claimScheduledSlot(pool, source) — the guarantee. generateQuestion calls it
//     before any paid call. Inside a transaction that holds an advisory lock, it
//     counts and, if there is room, inserts this call's ai_usage row, so the slot is
//     taken before the call starts rather than recorded after it ends. The lock
//     makes the count and the insert one step for every caller: two jobs that fire
//     together (the daily job and the deficit job both run at 00:00) cannot both
//     take the last slot, on one app instance or several.

const { getScheduledDailyCap, CAP_ENV } = require('./scheduledGenerationCap');
const { listenForClientErrors } = require('./clientErrorListener');

// The `source` each scheduled job passes to generateQuestion. A new scheduled job
// must be added here, or the cap does not see it.
const SCHEDULED_SOURCES = Object.freeze([
    'cron_daily',
    'cron_deficit',
    'cron_near_complete',
    'cron_lowest_count',
]);

const COUNT_TODAY_SQL = `
    SELECT COUNT(*)::int AS made
    FROM ai_usage
    WHERE endpoint = ANY($1::text[])
      AND user_id IS NULL
      AND created_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`;

// The longest any lock wait in the claim's transaction may last. A claim that times
// out is a skipped tick (ScheduledSlotBusyError), not a failure.
const LOCK_TIMEOUT_SQL = "SET LOCAL lock_timeout = '10s'";
const LOCK_NOT_AVAILABLE = '55P03';

const CLAIM_SQL = 'INSERT INTO ai_usage (user_id, endpoint) VALUES (NULL, $1) RETURNING id';

// pg_advisory_xact_lock(int4, int4). The two-key form has its own key space, apart
// from the single-bigint form node-pg-migrate uses for its lock. The pair is
// arbitrary; the Stripe webhook's locks use a different first key
// (SUBSCRIPTION_LOCK_KEY in ./stripeSubscriptions.js).
const CLAIM_LOCK_KEYS = Object.freeze([4127, 1]);

/** Thrown by claimScheduledSlot (and so by generateQuestion) when the day's cap is used up. */
class ScheduledCapReachedError extends Error {
    constructor(cap, made) {
        super('scheduled_cap_reached');
        this.name = 'ScheduledCapReachedError';
        this.code = 'scheduled_cap_reached';
        this.cap = cap;
        this.made = made;
    }
}

/**
 * Thrown (as a kind of ScheduledCapReachedError, so every job already skips on it)
 * when the claim could not get the advisory lock within LOCK_TIMEOUT_SQL's wait.
 */
class ScheduledSlotBusyError extends ScheduledCapReachedError {
    constructor(cap) {
        super(cap, null);
        this.name = 'ScheduledSlotBusyError';
        this.code = 'scheduled_slot_busy';
        this.busy = true;
    }
}

/** Logs a skipped scheduled tick: a lock-wait timeout as a warning, a reached cap as info. */
function logScheduledSkip(tag, state) {
    (state.busy ? console.warn : console.log)(`[${tag}] Skipping — ${capReachedText(state)}`);
}

/** The text a job logs after "Skipping — " when the cap stops it. */
function capReachedText({ cap, made, busy }) {
    if (busy) return `a lock wait timed out while claiming a slot (${CAP_ENV} ${cap})`;
    return `the scheduled daily cap is reached (${made} of ${cap} used today, ${CAP_ENV})`;
}

/**
 * @returns {Promise<null|{cap:number, made:number, reached:boolean}>} null when no
 *   cap is set (and no query is made).
 */
async function scheduledCapStatus(pool, env = process.env) {
    const cap = getScheduledDailyCap(env);
    if (cap === null) return null;
    const { rows } = await pool.query(COUNT_TODAY_SQL, [SCHEDULED_SOURCES]);
    const made = rows[0].made;
    return { cap, made, reached: made >= cap };
}

/**
 * Takes one of today's scheduled slots for a generation call, writing that call's
 * ai_usage row.
 *
 * @returns {Promise<number|null>} the ai_usage row id, or null when the cap does not
 *   apply (no cap set, or `source` is not a scheduled job). On null the caller records
 *   usage exactly as it did before the cap existed.
 * @throws {ScheduledCapReachedError} when today's slots are used up; nothing is written.
 */
async function claimScheduledSlot(pool, source, env = process.env) {
    if (!SCHEDULED_SOURCES.includes(source)) return null;
    const cap = getScheduledDailyCap(env);
    if (cap === null) return null;

    const client = await pool.connect();
    // Handle an 'error' event on the checked-out client (logged by the helper).
    const detachErrorListener = listenForClientErrors(client, 'scheduled-cap');
    let made;
    let usageId = null;
    try {
        await client.query('BEGIN');
        await client.query(LOCK_TIMEOUT_SQL);
        // Its own statement, before the count: under READ COMMITTED each statement
        // reads a snapshot taken when it starts, so the count must start after the
        // lock is held to see a row the previous holder committed.
        await client.query('SELECT pg_advisory_xact_lock($1, $2)', CLAIM_LOCK_KEYS);
        ({ rows: [{ made }] } = await client.query(COUNT_TODAY_SQL, [SCHEDULED_SOURCES]));
        if (made >= cap) {
            await client.query('ROLLBACK');
        } else {
            ({ rows: [{ id: usageId }] } = await client.query(CLAIM_SQL, [source]));
            await client.query('COMMIT');
        }
    } catch (err) {
        // Releasing with the error discards the connection, which ends its
        // transaction and frees the lock. A lock timeout leaves the connection
        // healthy, so it is rolled back and kept.
        let discard = err;
        if (err && err.code === LOCK_NOT_AVAILABLE) {
            try {
                await client.query('ROLLBACK');
                discard = undefined;
            } catch (_rollbackError) { /* discard the connection below */ }
        }
        detachErrorListener();
        client.release(discard);
        if (!discard) throw new ScheduledSlotBusyError(cap);
        throw err;
    }
    detachErrorListener();
    client.release();

    if (usageId === null) throw new ScheduledCapReachedError(cap, made);
    return usageId;
}

module.exports = {
    SCHEDULED_SOURCES,
    COUNT_TODAY_SQL,
    CLAIM_LOCK_KEYS,
    LOCK_TIMEOUT_SQL,
    ScheduledCapReachedError,
    ScheduledSlotBusyError,
    capReachedText,
    logScheduledSkip,
    scheduledCapStatus,
    claimScheduledSlot,
};
