const express = require('express');
const resolveUser = require('../middleware/resolveUser');
const adminOnly = require('../middleware/adminOnly');

// The `feedback` table doubles as the admin alert queue: the crons and several
// routes write rows with types the user must never be able to forge
// ('question_validity', 'video_rating', 'topic_validation', 'new_topic',
// 'question_flag'). So `type` is a whitelist of the three values the feedback
// form can send, not merely a length check — otherwise a user could post a row
// that renders in the admin queue wearing a system-alert badge.
const FEEDBACK_TYPES = ['suggestion', 'bug', 'general'];

// page_url is VARCHAR(500) and type is VARCHAR(50); exceeding either makes
// Postgres raise 22001, which the catch block below would surface as a 500.
// Reject over-length input here so the caller gets an honest 400 instead.
const MAX_PAGE_URL = 500;
const MAX_MESSAGE = 5000;

module.exports = (pool) => {
  const router = express.Router();

  // GET — list all feedback (admin only)
  router.get('/feedback', adminOnly(pool), async (req, res) => {
    try {
      const result = await pool.query(`
        SELECT f.id, f.type, f.message, f.page_url, f.created_at, f.status,
               f.metadata, u.azure_oid
        FROM feedback f
        LEFT JOIN users u ON f.user_id = u.id
        WHERE f.status = 'pending'
        ORDER BY f.created_at DESC
      `);
      res.json(result.rows);
    } catch (error) {
      console.error('Error fetching feedback:', error);
      res.status(500).json({ error: 'Failed to fetch feedback.' });
    }
  });

  // PATCH — update feedback status (admin only)
  router.patch('/feedback/:id', adminOnly(pool), async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return res.status(400).json({ error: 'Invalid feedback ID.' });
    const { status } = req.body;
    const valid = ['pending', 'addressed', 'ignored'];
    if (!valid.includes(status))
      return res.status(400).json({ error: 'Invalid status.' });
    try {
      await pool.query('UPDATE feedback SET status = $1 WHERE id = $2', [status, id]);
      res.json({ ok: true });
    } catch (error) {
      console.error('Error updating feedback status:', error);
      res.status(500).json({ error: 'Failed to update status.' });
    }
  });

  // POST — submit user feedback. Rate limited per-user in server.js.
  router.post('/feedback', async (req, res) => {
    const { type, message, page_url } = req.body;

    // typeof, not truthiness: reject a non-string message with 400 before .trim().
    if (typeof message !== 'string' || !message.trim()) {
      return res.status(400).json({ error: 'Message is required.' });
    }
    const trimmedMessage = message.trim();
    if (trimmedMessage.length > MAX_MESSAGE) {
      return res.status(400).json({ error: `Message must be ${MAX_MESSAGE} characters or fewer.` });
    }

    const feedbackType = type === undefined || type === null || type === '' ? 'general' : type;
    if (!FEEDBACK_TYPES.includes(feedbackType)) {
      return res.status(400).json({ error: 'Invalid feedback type.' });
    }

    const pageUrl = page_url === undefined || page_url === null || page_url === '' ? null : page_url;
    if (pageUrl !== null && (typeof pageUrl !== 'string' || pageUrl.length > MAX_PAGE_URL)) {
      return res.status(400).json({ error: `Page URL must be a string of ${MAX_PAGE_URL} characters or fewer.` });
    }

    try {
      const userId = await resolveUser(req, pool);
      await pool.query(
        'INSERT INTO feedback (user_id, type, message, page_url) VALUES ($1, $2, $3, $4)',
        [userId, feedbackType, trimmedMessage, pageUrl]
      );
      return res.json({ message: 'Feedback submitted. Thank you!' });
    } catch (error) {
      console.error('Error submitting feedback:', error);
      res.status(500).json({ error: 'Failed to submit feedback.' });
    }
  });

  return router;
};

// Exported for direct testing (the routes/adminCosts.js `parseDays` precedent).
// The (pool) => router factory above is still the default export, so
// `require('./routes/feedback')(pool)` in server.js is unchanged.
module.exports.FEEDBACK_TYPES = FEEDBACK_TYPES;
module.exports.MAX_MESSAGE = MAX_MESSAGE;
module.exports.MAX_PAGE_URL = MAX_PAGE_URL;
