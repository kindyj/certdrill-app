// True when the caller's Azure oid holds the 'admin' role in user_roles.
// A failed role lookup rejects, so it is never read as an answer either way: the
// request ends as an error (errorHandler.js, or the caller's own catch).
async function isAdmin(pool, oid) {
  if (!oid) return false;

  const { rows } = await pool.query(
    'SELECT 1 FROM user_roles ur JOIN users u ON u.id = ur.user_id WHERE u.azure_oid = $1 AND ur.role = $2',
    [oid, 'admin']
  );
  return rows.length > 0;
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
