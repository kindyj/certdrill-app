const express = require('express');
const resolveUser = require('../middleware/resolveUser');

module.exports = (pool) => {
  const router = express.Router();

  // POST — subscribe or update notification preferences
  router.post('/push/subscribe', async (req, res) => {
    const { endpoint, keys, notifyHour, utcOffsetMinutes } = req.body;
    if (!endpoint || !keys?.p256dh || !keys?.auth) {
      return res.status(400).json({ error: 'endpoint and keys are required.' });
    }
    const hour = Number.isInteger(notifyHour) && notifyHour >= 0 && notifyHour <= 23 ? notifyHour : 8;
    const offset = typeof utcOffsetMinutes === 'number' ? utcOffsetMinutes : 0;
    try {
      const userId = await resolveUser(req, pool);
      await pool.query(`
        INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, notify_hour, utc_offset_minutes)
        VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (endpoint) DO UPDATE
          SET p256dh = EXCLUDED.p256dh,
              auth = EXCLUDED.auth,
              notify_hour = EXCLUDED.notify_hour,
              utc_offset_minutes = EXCLUDED.utc_offset_minutes
      `, [userId, endpoint, keys.p256dh, keys.auth, hour, offset]);
      return res.json({ ok: true });
    } catch (err) {
      console.error('Error saving push subscription:', err);
      res.status(500).json({ error: 'Database error.' });
    }
  });

  // DELETE — unsubscribe
  router.delete('/push/subscribe', async (req, res) => {
    const { endpoint } = req.body;
    if (!endpoint) return res.status(400).json({ error: 'endpoint is required.' });
    try {
      const userId = await resolveUser(req, pool);
      await pool.query(
        'DELETE FROM push_subscriptions WHERE endpoint = $1 AND user_id = $2',
        [endpoint, userId]
      );
      return res.json({ ok: true });
    } catch (err) {
      console.error('Error deleting push subscription:', err);
      res.status(500).json({ error: 'Database error.' });
    }
  });

  return router;
};
