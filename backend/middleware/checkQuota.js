const resolveUser = require('./resolveUser');
const { paidCallStarted } = require('./paidCall');
const { listenForClientErrors } = require('../functions/clientErrorListener');

// pg_advisory_xact_lock(int4, int4), keyed by the user. The first key keeps these locks
// apart from the scheduled generation cap's (functions/scheduledGenerationCount.js) and
// the Stripe webhook's (functions/stripeSubscriptions.js).
const QUOTA_LOCK_KEY = 4129;

// The longest any lock wait in the claim's transaction may last. The lock is held for a
// few statements only. A waiting request holds one of the pool's connections, so this is
// shorter than the time a request waits for a connection (server.js,
// connectionTimeoutMillis).
const LOCK_TIMEOUT_SQL = "SET LOCAL lock_timeout = '2s'";
const LOCK_NOT_AVAILABLE = '55P03';

const COUNT_TODAY_SQL = `
    SELECT COUNT(*) FROM ai_usage
    WHERE user_id = $1 AND endpoint = $2 AND created_at >= CURRENT_DATE`;

const RECORD_USE_SQL = 'INSERT INTO ai_usage (user_id, endpoint) VALUES ($1, $2) RETURNING id';

/** Thrown by claimDailyUse when it could not get the user's lock within LOCK_TIMEOUT_SQL's wait. */
class QuotaBusyError extends Error {
    constructor() {
        super('a lock wait timed out while checking the daily quota');
        this.name = 'QuotaBusyError';
    }
}

/**
 * Takes one of the user's uses of `endpoint` for today, writing its ai_usage row. The
 * count and the insert run in one transaction that holds the user's lock, so they are one
 * step for every request from that user, on one app instance or several.
 *
 * @returns {Promise<number|null>} the ai_usage row id, or null when `limit` rows exist
 *   already; then nothing is written.
 * @throws {QuotaBusyError} when the lock wait times out; nothing is written.
 */
async function claimDailyUse(pool, userId, endpoint, limit) {
    const client = await pool.connect();
    const detachErrorListener = listenForClientErrors(client, 'checkQuota');
    let usageId = null;
    try {
        await client.query('BEGIN');
        await client.query(LOCK_TIMEOUT_SQL);
        // Its own statement, before the count: under READ COMMITTED each statement reads a
        // snapshot taken when it starts, so the count must start after the lock is held to
        // see a row the previous holder committed.
        await client.query('SELECT pg_advisory_xact_lock($1, $2)', [QUOTA_LOCK_KEY, userId]);
        const { rows } = await client.query(COUNT_TODAY_SQL, [userId, endpoint]);
        if (parseInt(rows[0].count, 10) >= limit) {
            await client.query('ROLLBACK');
        } else {
            ({ rows: [{ id: usageId }] } = await client.query(RECORD_USE_SQL, [userId, endpoint]));
            await client.query('COMMIT');
        }
    } catch (err) {
        // Releasing with the error discards the connection, which ends its transaction and
        // frees the lock. A lock timeout leaves the connection healthy, so it is rolled
        // back and kept.
        let discard = err;
        if (err.code === LOCK_NOT_AVAILABLE) {
            try {
                await client.query('ROLLBACK');
                discard = undefined;
            } catch (_rollbackError) { /* discard the connection below */ }
        }
        detachErrorListener();
        client.release(discard);
        throw err.code === LOCK_NOT_AVAILABLE ? new QuotaBusyError() : err;
    }
    detachErrorListener();
    client.release();
    return usageId;
}

function checkQuota(pool, endpoint, limit) {
    return async (req, res, next) => {
        try {
            const callerOid = req.auth?.oid || req.auth?.sub;

            // Check DB roles (primary) then env var fallback — mirrors adminOnly.js
            let isAdmin = false;
            if (callerOid) {
                const { rows: roleRows } = await pool.query(
                    'SELECT 1 FROM user_roles ur JOIN users u ON u.id = ur.user_id WHERE u.azure_oid = $1 AND ur.role = $2',
                    [callerOid, 'admin']
                );
                if (roleRows.length) isAdmin = true;
                if (!isAdmin) {
                    const adminOids = (process.env.ADMIN_OIDS || '').split(',').map(s => s.trim()).filter(Boolean);
                    if (adminOids.includes(callerOid)) isAdmin = true;
                }
            }

            const userId = await resolveUser(req, pool);
            req.userId = userId; // available to downstream handlers

            // Charge at admission: the usage row is written before the route runs, so it
            // counts however the response later ends. It is removed only when the response
            // finishes with 400 or more before the route started a paid call (paidCall.js);
            // any other finish writes the row's duration. A response that never finishes
            // keeps its row, without a duration. The limit applies to non-admins only.
            let usageId;
            if (isAdmin) {
                ({ rows: [{ id: usageId }] } = await pool.query(RECORD_USE_SQL, [userId, endpoint]));
            } else {
                usageId = await claimDailyUse(pool, userId, endpoint, limit);
                if (usageId === null) {
                    return res.status(429).json({
                        error: `Daily limit of ${limit} reached for ${endpoint}. Try again tomorrow.`
                    });
                }
            }
            const startedAt = Date.now();
            res.once('finish', () => {
                const settle = res.statusCode >= 400 && !paidCallStarted(res)
                    ? pool.query('DELETE FROM ai_usage WHERE id = $1', [usageId])
                    : pool.query('UPDATE ai_usage SET duration_ms = $1 WHERE id = $2', [Date.now() - startedAt, usageId]);
                // A failure here is logged; the response has already been sent.
                settle.catch((err) => console.error('[checkQuota] Failed to settle usage row:', err.message));
            });

            next();
        } catch (err) {
            if (err instanceof QuotaBusyError) {
                console.warn(`[checkQuota] ${endpoint}: ${err.message}`);
                return res.status(503).json({
                    error: 'Your daily limit could not be checked just now. Please try again in a moment.',
                    code: 'quota_busy',
                });
            }
            console.error('[checkQuota] Error:', err.message);
            res.status(500).json({ error: 'Internal server error.' });
        }
    };
}

module.exports = Object.assign(checkQuota, { QUOTA_LOCK_KEY });
