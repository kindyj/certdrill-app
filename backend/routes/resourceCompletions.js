const express = require('express');
const resolveUser = require('../middleware/resolveUser');

const VALID_RESOURCE_TYPES = new Set(['video', 'short_video', 'lab', 'docs']);

module.exports = (pool) => {
  const router = express.Router();

  // GET /api/resource-completions/:questionId
  router.get('/resource-completions/:questionId', async (req, res) => {
    const questionId = parseInt(req.params.questionId, 10);
    if (isNaN(questionId)) return res.status(400).json({ error: 'Invalid question ID.' });
    try {
      const userId = await resolveUser(req, pool);
      const result = await pool.query(
        'SELECT resource_type FROM user_resource_completions WHERE user_id = $1 AND question_id = $2',
        [userId, questionId]
      );
      return res.json({ completions: result.rows.map(r => r.resource_type) });
    } catch (err) {
      console.error('Error fetching resource completions:', err);
      return res.status(500).json({ error: 'Database query error' });
    }
  });

  // POST /api/resource-completions
  router.post('/resource-completions', async (req, res) => {
    const { question_id, resource_type } = req.body;
    if (!question_id || !resource_type) return res.status(400).json({ error: 'question_id and resource_type are required.' });
    if (!VALID_RESOURCE_TYPES.has(resource_type)) return res.status(400).json({ error: 'Invalid resource_type.' });
    try {
      const userId = await resolveUser(req, pool);
      await pool.query(
        `INSERT INTO user_resource_completions (user_id, question_id, resource_type)
         VALUES ($1, $2, $3)
         ON CONFLICT ON CONSTRAINT urc_unique DO NOTHING`,
        [userId, question_id, resource_type]
      );
      return res.json({ ok: true });
    } catch (err) {
      console.error('Error inserting resource completion:', err);
      return res.status(500).json({ error: 'Database query error' });
    }
  });

  // DELETE /api/resource-completions/:questionId/:resourceType
  router.delete('/resource-completions/:questionId/:resourceType', async (req, res) => {
    const questionId = parseInt(req.params.questionId, 10);
    const { resourceType } = req.params;
    if (isNaN(questionId)) return res.status(400).json({ error: 'Invalid question ID.' });
    if (!VALID_RESOURCE_TYPES.has(resourceType)) return res.status(400).json({ error: 'Invalid resource_type.' });
    try {
      const userId = await resolveUser(req, pool);
      await pool.query(
        'DELETE FROM user_resource_completions WHERE user_id = $1 AND question_id = $2 AND resource_type = $3',
        [userId, questionId, resourceType]
      );
      return res.json({ ok: true });
    } catch (err) {
      console.error('Error deleting resource completion:', err);
      return res.status(500).json({ error: 'Database query error' });
    }
  });

  return router;
};
