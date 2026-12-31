const express = require('express');
const resolveUser = require('../middleware/resolveUser');
const { isGenerationPaused } = require('../functions/generationPause');
const { makeTimeZoneCheck } = require('../functions/timeZoneNames');
const { isSubscribed } = require('../functions/stripeSubscriptions');
const { paywallStatus } = require('../functions/freeQuestionLimit');

module.exports = (pool) => {
  const router = express.Router();
  const isKnownTimeZone = makeTimeZoneCheck(pool);

  // The caller's `plan` for GET /api/me: 'subscribed' while isSubscribed() holds,
  // else 'free', and null when the lookup fails. That failure is handled here on
  // its own, so the roles and generationPaused that drive the UI still arrive.
  // Gate paid features on isSubscribed() itself, never on this field.
  const planOf = (userId) => isSubscribed(pool, userId).then(
    (subscribed) => (subscribed ? 'subscribed' : 'free'),
    () => {
      console.error('[me] plan lookup failed; answering plan: null');
      return null;
    },
  );

  // The caller's `paywall` for GET /api/me: { enabled: false } while the switch is off,
  // else the daily limit and how much of it is used today. Null when its lookup fails,
  // handled here on its own for the same reason as the plan. For display only.
  const paywallOf = (userId) => paywallStatus(pool, userId).catch(() => {
    console.error('[me] paywall lookup failed; answering paywall: null');
    return null;
  });

  // GET /api/me — returns the authenticated caller's roles, plus whether new
  // question generation is currently paused. RolesContext already fetches this on
  // every authenticated load, so it is the cheapest way for the UI to stop
  // offering buttons that cannot work — including "Replace", which deletes the
  // current question BEFORE generating a new one.
  //
  // `timeZone` is the zone saved on the user (null if none), so the client saves
  // the browser's zone only when it differs.
  //
  // `plan` comes from planOf above. Roles are reported separately and do not
  // change it. `paywall` comes from paywallOf.
  router.get('/me', async (req, res) => {
    try {
      const userId = await resolveUser(req, pool);
      const [rolesResult, userResult, plan, paywall] = await Promise.all([
        pool.query('SELECT role FROM user_roles WHERE user_id = $1', [userId]),
        pool.query('SELECT time_zone FROM users WHERE id = $1', [userId]),
        planOf(userId),
        paywallOf(userId),
      ]);
      res.json({
        roles: rolesResult.rows.map(r => r.role),
        generationPaused: isGenerationPaused(),
        timeZone: userResult.rows[0].time_zone,
        plan,
        paywall,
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
