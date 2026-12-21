const express = require('express');
const resolveUser = require('../middleware/resolveUser');
const { isGenerationPaused } = require('../functions/generationPause');
const { makeTimeZoneCheck } = require('../functions/timeZoneNames');
const { isSubscribed } = require('../functions/stripeSubscriptions');

module.exports = (pool) => {
  const router = express.Router();
  const isKnownTimeZone = makeTimeZoneCheck(pool);

  // GET /api/me — returns the authenticated caller's roles, plus whether new
  // question generation is currently paused. RolesContext already fetches this on
  // every authenticated load, so it is the cheapest way for the UI to stop
  // offering buttons that cannot work — including "Replace", which deletes the
  // current question BEFORE generating a new one.
  //
  // `timeZone` is the zone saved on the user (null if none), so the client saves
  // the browser's zone only when it differs.
  //
  // `plan` is 'subscribed' while isSubscribed() holds for the caller, else 'free'.
  // Roles are reported separately and do not change it.
  router.get('/me', async (req, res) => {
    try {
      const userId = await resolveUser(req, pool);
      const [rolesResult, userResult, subscribed] = await Promise.all([
        pool.query('SELECT role FROM user_roles WHERE user_id = $1', [userId]),
        pool.query('SELECT time_zone FROM users WHERE id = $1', [userId]),
        isSubscribed(pool, userId),
      ]);
      res.json({
        roles: rolesResult.rows.map(r => r.role),
        generationPaused: isGenerationPaused(),
        timeZone: userResult.rows[0].time_zone,
        plan: subscribed ? 'subscribed' : 'free',
      });
    } catch (err) {
      console.error('[me] error:', err.message);
      res.status(500).json({ error: 'Failed to fetch roles.' });
    }
  });

  // PUT /api/me/time-zone — saves the IANA time zone name the browser reports.
  // The Profile page counts the user's days in it. A name PostgreSQL does not
  // list in pg_timezone_names is refused and nothing is stored.
  router.put('/me/time-zone', async (req, res) => {
    const { timeZone } = req.body;
    if (typeof timeZone !== 'string') {
      return res.status(400).json({ error: 'timeZone must be a string.' });
    }
    try {
      if (!(await isKnownTimeZone(timeZone))) {
        return res.status(400).json({ error: 'Unknown time zone.' });
      }
      const userId = await resolveUser(req, pool);
      await pool.query('UPDATE users SET time_zone = $2 WHERE id = $1', [userId, timeZone]);
      res.json({ timeZone });
    } catch (err) {
      console.error('[me] time zone error:', err.message);
      res.status(500).json({ error: 'Failed to save time zone.' });
    }
  });

  return router;
};
