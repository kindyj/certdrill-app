const express = require('express');
const OpenAI = require('openai');
const resolveUser = require('../middleware/resolveUser');

module.exports = (pool) => {
  const router = express.Router();

  // GET /api/comments/:questionId
  // Returns all comments for a question and the caller's user_id for delete-button gating
  router.get('/comments/:questionId', async (req, res) => {
    const questionId = parseInt(req.params.questionId, 10);
    try {
      const viewerUserId = await resolveUser(req, pool);
      const result = await pool.query(
        'SELECT id, user_id, body, created_at FROM question_comments WHERE question_id = $1 ORDER BY created_at ASC',
        [questionId]
      );
      return res.json({ viewer_user_id: viewerUserId, comments: result.rows });
    } catch (err) {
      console.error('Error fetching comments:', err);
      return res.status(500).json({ error: 'Database query error' });
    }
  });

  // POST /api/comments/:questionId
  // Body: { body }  — moderates via OpenAI then inserts
  router.post('/comments/:questionId', async (req, res) => {
    const questionId = parseInt(req.params.questionId, 10);

    // typeof, not truthiness: reject a non-string body with 400 before .trim(). See #68.
    const raw = req.body.body;
    if (typeof raw !== 'string' || !raw.trim()) {
      return res.status(400).json({ error: 'Comment body is required.' });
    }
    const body = raw.trim();
    if (body.length > 1000) return res.status(400).json({ error: 'Comment must be 1000 characters or fewer.' });

    try {
      const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
      const mod = await openai.moderations.create({ input: body });
      if (mod.results[0].flagged) {
        return res.status(400).json({ error: 'Comment contains inappropriate content.' });
      }

      const userId = await resolveUser(req, pool);
      const result = await pool.query(
        'INSERT INTO question_comments (question_id, user_id, body) VALUES ($1, $2, $3) RETURNING *',
        [questionId, userId, body]
      );
      return res.status(201).json(result.rows[0]);
    } catch (err) {
      console.error('Error posting comment:', err);
      return res.status(500).json({ error: 'Failed to post comment.' });
    }
  });

  // DELETE /api/comments/:commentId
  // Author or admin may delete
  router.delete('/comments/:commentId', async (req, res) => {
    const commentId = parseInt(req.params.commentId, 10);
    try {
      const userId = await resolveUser(req, pool);

      const lookup = await pool.query(
        'SELECT user_id FROM question_comments WHERE id = $1',
        [commentId]
      );
      if (lookup.rows.length === 0) return res.status(404).json({ error: 'Comment not found.' });

      const isAuthor = lookup.rows[0].user_id === userId;
      const adminOids = (process.env.ADMIN_OIDS || '').split(',').map(s => s.trim()).filter(Boolean);
      const callerOid = req.auth?.oid || req.auth?.sub;
      const isAdmin = callerOid && adminOids.includes(callerOid);

      if (!isAuthor && !isAdmin) return res.status(403).json({ error: 'Not authorized to delete this comment.' });

      await pool.query('DELETE FROM question_comments WHERE id = $1', [commentId]);
      return res.json({ success: true });
    } catch (err) {
      console.error('Error deleting comment:', err);
      return res.status(500).json({ error: 'Failed to delete comment.' });
    }
  });

  return router;
};
