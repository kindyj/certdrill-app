const express = require('express');
const adminOnly = require('../middleware/adminOnly');

module.exports = (pool) => {
  const router = express.Router();

  // GET /api/topics/search?q=text — search all topics across domains/groups
  router.get('/topics/search', async (req, res) => {
    const q = req.query.q;
    if (!q || typeof q !== 'string' || q.trim().length < 2) {
      return res.status(400).json({ error: 'q must be at least 2 characters.' });
    }
    if (q.length > 100) {
      return res.status(400).json({ error: 'q too long.' });
    }
    const param = `%${q.trim()}%`;
    try {
      const result = await pool.query(
        `SELECT t.id, t.name, t.vendor, t.examnumber,
                g.id AS group_id, g.name AS group_name,
                d.id AS domain_id, d.name AS domain_name
         FROM topics t
         JOIN groups g ON g.id = t.group_id
         JOIN domains d ON d.id = g.domain_id
         WHERE t.deleted_at IS NULL
           AND (t.name ILIKE $1 OR t.vendor ILIKE $1
                OR t.examnumber ILIKE $1 OR t.official_url ILIKE $1)
         ORDER BY t.name
         LIMIT 20`,
        [param]
      );
      return res.json(result.rows);
    } catch (error) {
      console.error('Error searching topics:', error);
      res.status(500).json({ error: 'Database query error' });
    }
  });

  // GET topics by group ID, sorted by vendor then name
  router.get('/topics/:groupId', async (req, res) => {
    const groupId = parseInt(req.params.groupId, 10);
    try {
      const result = await pool.query(
        'SELECT * FROM topics WHERE group_id = $1 AND deleted_at IS NULL ORDER BY vendor, name',
        [groupId]
      );
      return res.json(result.rows);
    } catch (error) {
      console.error('Error fetching topics:', error);
      res.status(500).json({ error: 'Database query error' });
    }
  });

  // PATCH /api/topics/:id — admin-only update of official_url
  router.patch('/topics/:id', adminOnly(pool), async (req, res) => {
    const topicId = parseInt(req.params.id, 10);
    const { official_url } = req.body;

    if (official_url !== null && official_url !== undefined) {
      if (typeof official_url !== 'string') {
        return res.status(400).json({ error: 'official_url must be a string or null.' });
      }
      if (official_url.length > 2048) {
        return res.status(400).json({ error: 'official_url too long.' });
      }
    }

    try {
      const result = await pool.query(
        'UPDATE topics SET official_url = $1 WHERE id = $2 RETURNING *',
        [official_url ?? null, topicId]
      );
      if (result.rows.length === 0) return res.status(404).json({ error: 'Topic not found.' });
      return res.json(result.rows[0]);
    } catch (error) {
      console.error('Error updating topic:', error);
      res.status(500).json({ error: 'Database query error' });
    }
  });

  return router;
};
