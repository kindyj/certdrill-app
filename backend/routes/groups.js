const express = require('express');
const adminOnly = require('../middleware/adminOnly');

module.exports = (pool) => {
  const router = express.Router();

  // GET groups by domain ID
  router.get('/groups/:domainId', async (req, res) => {
    const domainId = parseInt(req.params.domainId, 10);
    try {
      const result = await pool.query(
        'SELECT * FROM groups WHERE domain_id = $1 ORDER BY name',
        [domainId]
      );
      return res.json(result.rows);
    } catch (error) {
      console.error('Error fetching groups:', error);
      res.status(500).json({ error: 'Database query error' });
    }
  });

  // POST a new group (admin only)
  router.post('/groups', adminOnly(pool), async (req, res) => {
    const { groupName, domainId } = req.body;
    // typeof, not truthiness: reject a non-string groupName before .trim(). See #68.
    if (typeof groupName !== 'string' || !groupName.trim()) {
      return res.status(400).json({ error: 'Group name is required.' });
    }
    if (!domainId) {
      return res.status(400).json({ error: 'domainId is required.' });
    }
    try {
      const existing = await pool.query(
        'SELECT id FROM groups WHERE LOWER(name) = LOWER($1) AND domain_id = $2',
        [groupName.trim(), domainId]
      );
      if (existing.rows.length > 0) {
        return res.status(409).json({ error: 'Group already exists in this domain.' });
      }
      const result = await pool.query(
        'INSERT INTO groups (name, domain_id) VALUES ($1, $2) RETURNING *',
        [groupName.trim(), domainId]
      );
      return res.status(201).json({ newGroup: result.rows[0] });
    } catch (error) {
      console.error('Error adding group:', error);
      res.status(500).json({ error: 'Database error.' });
    }
  });

  return router;
};
