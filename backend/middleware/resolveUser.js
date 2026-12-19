async function resolveUser(req, pool) {
    // Azure B2C includes `oid` only if configured as an application claim in the user flow.
    // `sub` is always present. Use whichever is available.
    const userKey = req.auth?.oid || req.auth?.sub;
    if (!userKey) {
        console.error('[resolveUser] No oid/sub in token. Claims present:', Object.keys(req.auth || {}));
        throw new Error('No user identifier claim in token');
    }

    const displayName = req.auth?.name || null;

    const result = await pool.query(
        `INSERT INTO users (azure_oid, display_name) VALUES ($1, $2)
         ON CONFLICT (azure_oid) DO UPDATE
           SET display_name = COALESCE(EXCLUDED.display_name, users.display_name)
         RETURNING id`,
        [userKey, displayName]
    );
    return result.rows[0].id;
}

module.exports = resolveUser;
