const webpush = require('web-push');

webpush.setVapidDetails(
  process.env.VAPID_SUBJECT,
  process.env.VAPID_PUBLIC_KEY,
  process.env.VAPID_PRIVATE_KEY,
);

/**
 * Send a push notification to a list of subscriptions.
 * Automatically removes expired/invalid subscriptions (410/404).
 *
 * @param {Pool} pool
 * @param {Array<{id, endpoint, p256dh, auth}>} subs
 * @param {{title, body, icon, badge, data}} payload
 */
async function sendPushNotifications(pool, subs, payload) {
  await Promise.allSettled(subs.map(async (sub) => {
    try {
      await webpush.sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        JSON.stringify(payload)
      );
      await pool.query(
        'UPDATE push_subscriptions SET last_notified_at = NOW() WHERE id = $1',
        [sub.id]
      );
    } catch (err) {
      if (err.statusCode === 410 || err.statusCode === 404) {
        await pool.query('DELETE FROM push_subscriptions WHERE id = $1', [sub.id]);
      } else {
        console.error(`[push] Failed to send to subscription ${sub.id}:`, err.message);
      }
    }
  }));
}

module.exports = sendPushNotifications;
