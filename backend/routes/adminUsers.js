const express = require('express');
const adminOnly = require('../middleware/adminOnly');

module.exports = (pool) => {
  const router = express.Router();

  // GET /api/admin/users — list all users with their roles
  router.get('/admin/users', adminOnly(pool), async (req, res) => {
    try {
      const { rows } = await pool.query(`
        SELECT u.id, u.display_name, u.azure_oid, u.created_at,
               COALESCE(
                 JSON_AGG(ur.role ORDER BY ur.granted_at) FILTER (WHERE ur.role IS NOT NULL),
                 '[]'
               ) AS roles
        FROM users u
        LEFT JOIN user_roles ur ON ur.user_id = u.id
        GROUP BY u.id
        ORDER BY u.created_at DESC
      `);
      res.json(rows);
    } catch (err) {
      console.error('[adminUsers] GET /admin/users error:', err.message);
      res.status(500).json({ error: 'Failed to fetch users.' });
    }
  });

  // POST /api/admin/users/:userId/roles/:role — grant a role
  router.post('/admin/users/:userId/roles/:role', adminOnly(pool), async (req, res) => {
    const userId = parseInt(req.params.userId, 10);
    const { role } = req.params;

    if (!['admin', 'beta_tester'].includes(role)) {
      return res.status(400).json({ error: 'Invalid role. Must be admin or beta_tester.' });
    }
    if (isNaN(userId)) return res.status(400).json({ error: 'Invalid userId.' });

    try {
      await pool.query(
        'INSERT INTO user_roles (user_id, role) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [userId, role]
      );
      res.status(201).json({ userId, role });
    } catch (err) {
      console.error('[adminUsers] grant role error:', err.message);
      res.status(500).json({ error: 'Failed to grant role.' });
    }
  });

  // DELETE /api/admin/users/:userId/roles/:role — revoke a role
  router.delete('/admin/users/:userId/roles/:role', adminOnly(pool), async (req, res) => {
    const userId = parseInt(req.params.userId, 10);
    const { role } = req.params;

    if (!['admin', 'beta_tester'].includes(role)) {
      return res.status(400).json({ error: 'Invalid role. Must be admin or beta_tester.' });
    }
    if (isNaN(userId)) return res.status(400).json({ error: 'Invalid userId.' });

    try {
      await pool.query(
        'DELETE FROM user_roles WHERE user_id = $1 AND role = $2',
        [userId, role]
      );
      res.json({ userId, role, revoked: true });
    } catch (err) {
      console.error('[adminUsers] revoke role error:', err.message);
      res.status(500).json({ error: 'Failed to revoke role.' });
    }
  });

  // GET /api/admin/activity — last 20 user answers, excluding the requesting admin
  router.get('/admin/activity', adminOnly(pool), async (req, res) => {
    const oid = req.auth?.oid || req.auth?.sub;
    try {
      const { rows } = await pool.query(`
        SELECT ua.id, ua.selected_answer, ua.is_correct, ua.confidence, ua.answered_at,
               u.display_name,
               q.question_text,
               t.name AS topic_name
        FROM user_answers ua
        JOIN users u ON u.id = ua.user_id
        JOIN questions q ON q.id = ua.question_id
        JOIN topics t ON t.id = q.topic_id
        WHERE u.azure_oid != $1
        ORDER BY ua.answered_at DESC
        LIMIT 20
      `, [oid]);
      res.json(rows);
    } catch (err) {
      console.error('[adminActivity] error:', err.message);
      res.status(500).json({ error: 'Failed to fetch activity.' });
    }
  });

  return router;
};
