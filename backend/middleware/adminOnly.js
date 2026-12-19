module.exports = function adminOnly(pool) {
  return async function(req, res, next) {
    const oid = req.auth?.oid || req.auth?.sub;
    if (!oid) return res.status(403).json({ error: 'Admin access required.' });

    try {
      const { rows } = await pool.query(
        'SELECT 1 FROM user_roles ur JOIN users u ON u.id = ur.user_id WHERE u.azure_oid = $1 AND ur.role = $2',
        [oid, 'admin']
      );
      if (rows.length) return next();
    } catch (err) {
      console.error('[adminOnly] DB check failed:', err.message);
    }

    // Fallback to env var during transition period
    const adminOids = (process.env.ADMIN_OIDS || '').split(',').map(s => s.trim()).filter(Boolean);
    if (adminOids.includes(oid)) return next();

    return res.status(403).json({ error: 'Admin access required.' });
  };
};
