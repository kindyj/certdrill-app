// True when the caller's Azure oid holds the 'admin' role in user_roles.
// ADMIN_OIDS is kept as a fallback during the transition period.
// A failed role lookup is logged and falls through to that fallback.
async function isAdmin(pool, oid) {
  if (!oid) return false;

  try {
    const { rows } = await pool.query(
      'SELECT 1 FROM user_roles ur JOIN users u ON u.id = ur.user_id WHERE u.azure_oid = $1 AND ur.role = $2',
      [oid, 'admin']
    );
    if (rows.length) return true;
  } catch (err) {
    console.error('[adminOnly] DB check failed:', err.message);
  }

  const adminOids = (process.env.ADMIN_OIDS || '').split(',').map(s => s.trim()).filter(Boolean);
  return adminOids.includes(oid);
}

function adminOnly(pool) {
  return async function(req, res, next) {
    const oid = req.auth?.oid || req.auth?.sub;
    if (await isAdmin(pool, oid)) return next();
    return res.status(403).json({ error: 'Admin access required.' });
  };
}

module.exports = adminOnly;
module.exports.isAdmin = isAdmin;
