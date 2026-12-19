const express = require('express');
const adminOnly = require('../middleware/adminOnly');

module.exports = (pool) => {
  const router = express.Router();

  // GET all domains with their groups nested (single round-trip for sidebar init)
  router.get('/domains/with-groups', async (req, res) => {
    try {
      const result = await pool.query(`
        SELECT d.id, d.name, g.id AS group_id, g.name AS group_name
        FROM domains d
        LEFT JOIN groups g ON g.domain_id = d.id
        ORDER BY d.name, g.name
      `);
      const domainsMap = new Map();
      for (const row of result.rows) {
        if (!domainsMap.has(row.id)) {
          domainsMap.set(row.id, { id: row.id, name: row.name, groups: [] });
        }
        if (row.group_id) {
          domainsMap.get(row.id).groups.push({ id: row.group_id, name: row.group_name });
        }
      }
      return res.json([...domainsMap.values()]);
    } catch (error) {
      console.error('Error fetching domains with groups:', error);
      res.status(500).json({ error: 'Database query error' });
    }
  });

  // GET all domains sorted by name
  router.get('/domains', async (req, res) => {
    try {
      const result = await pool.query('SELECT * FROM domains ORDER BY name');
      return res.json(result.rows);
    } catch (error) {
      console.error('Error fetching domains:', error);
      res.status(500).json({ error: 'Database query error' });
    }
  });

  // POST a new domain (admin only)
  router.post('/domains', adminOnly(pool), async (req, res) => {
    const { domainName } = req.body;
    // typeof, not truthiness: reject a non-string domainName before .trim(). See #68.
    if (typeof domainName !== 'string' || !domainName.trim()) {
      return res.status(400).json({ error: 'Domain name is required.' });
    }
    try {
      const existing = await pool.query(
        'SELECT id FROM domains WHERE LOWER(name) = LOWER($1)',
        [domainName.trim()]
      );
      if (existing.rows.length > 0) {
        return res.status(409).json({ error: 'Domain already exists.' });
      }
      const result = await pool.query(
        'INSERT INTO domains (name) VALUES ($1) RETURNING *',
        [domainName.trim()]
      );
      return res.status(201).json({ newDomain: result.rows[0] });
    } catch (error) {
      console.error('Error adding domain:', error);
      res.status(500).json({ error: 'Database error.' });
    }
  });

  return router;
};
