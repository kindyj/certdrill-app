const express = require('express');
const resolveUser = require('../middleware/resolveUser');
const { isGenerationPaused } = require('../functions/generationPause');
const { isSubscribed } = require('../functions/stripeSubscriptions');

module.exports = (pool) => {
  const router = express.Router();

  // GET /api/me — returns the authenticated caller's roles, plus whether new
  // question generation is currently paused. RolesContext already fetches this on
  // every authenticated load, so it is the cheapest way for the UI to stop
  // offering buttons that cannot work — including "Replace", which deletes the
  // current question BEFORE generating a new one.
  //
  // `plan` is 'subscribed' while isSubscribed() holds for the caller, else 'free'.
  // Roles are reported separately and do not change it.
  router.get('/me', async (req, res) => {
    try {
      const userId = await resolveUser(req, pool);
      const { rows } = await pool.query(
        'SELECT role FROM user_roles WHERE user_id = $1',
        [userId]
      );
      const plan = (await isSubscribed(pool, userId)) ? 'subscribed' : 'free';
      res.json({ roles: rows.map(r => r.role), generationPaused: isGenerationPaused(), plan });
    } catch (err) {
      console.error('[me] error:', err.message);
      res.status(500).json({ error: 'Failed to fetch roles.' });
    }
  });

  return router;
};
