const resolveUser = require('./resolveUser');
const { paidCallStarted } = require('./paidCall');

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

            // Enforce quota for non-admins only
            if (!isAdmin) {
                const { rows } = await pool.query(
                    `SELECT COUNT(*) FROM ai_usage
                     WHERE user_id = $1 AND endpoint = $2 AND created_at >= CURRENT_DATE`,
                    [userId, endpoint]
                );

                if (parseInt(rows[0].count, 10) >= limit) {
                    return res.status(429).json({
                        error: `Daily limit of ${limit} reached for ${endpoint}. Try again tomorrow.`
                    });
                }
            }

            // Charge at admission: the usage row is written before the route runs, so it
            // counts however the response later ends. It is removed only when the response
            // finishes with 400 or more before the route started a paid call (paidCall.js);
            // any other finish writes the row's duration. A response that never finishes
            // keeps its row, without a duration.
            const { rows: [usage] } = await pool.query(
                'INSERT INTO ai_usage (user_id, endpoint) VALUES ($1, $2) RETURNING id',
                [userId, endpoint]
            );
            const startedAt = Date.now();
            res.once('finish', () => {
                const settle = res.statusCode >= 400 && !paidCallStarted(res)
                    ? pool.query('DELETE FROM ai_usage WHERE id = $1', [usage.id])
                    : pool.query('UPDATE ai_usage SET duration_ms = $1 WHERE id = $2', [Date.now() - startedAt, usage.id]);
                // A failure here is logged; the response has already been sent.
                settle.catch((err) => console.error('[checkQuota] Failed to settle usage row:', err.message));
            });

            next();
        } catch (err) {
            console.error('[checkQuota] Error:', err.message);
            res.status(500).json({ error: 'Internal server error.' });
        }
    };
}

module.exports = checkQuota;
