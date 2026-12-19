const sendPushNotifications = require('./sendPushNotifications');

async function sendDailyReminders(pool) {
  if (!process.env.VAPID_PUBLIC_KEY) return;

  const utcHour = new Date().getUTCHours();

  // Fetch all subscriptions not notified in the last 23 hours
  const { rows: allSubs } = await pool.query(`
    SELECT id, user_id, endpoint, p256dh, auth, notify_hour, utc_offset_minutes
    FROM push_subscriptions
    WHERE last_notified_at IS NULL OR last_notified_at < NOW() - INTERVAL '23 hours'
  `);

  // Filter to users whose local hour matches their preferred notify_hour
  const dueSubs = allSubs.filter((sub) => {
    // JS getTimezoneOffset(): positive = west of UTC (EST = 300), local = UTC - offset
    const localHour = (((utcHour * 60 - sub.utc_offset_minutes) / 60) % 24 + 24) % 24;
    return Math.floor(localHour) === sub.notify_hour;
  });

  if (!dueSubs.length) return;

  console.log(`[push-cron] ${dueSubs.length} subscription(s) due for notification`);

  for (const sub of dueSubs) {
    // Find this user's soonest upcoming exam goal
    const { rows: goals } = await pool.query(`
      SELECT g.topic AS topic_id, t.name AS topic_name, g.goal_date,
             gr.id AS group_id, d.id AS domain_id
      FROM goals g
      JOIN topics t ON t.id = g.topic
      JOIN groups gr ON gr.id = t.group_id
      JOIN domains d ON d.id = gr.domain_id
      WHERE g.user_id = $1 AND g.goal_date >= CURRENT_DATE
      ORDER BY g.goal_date ASC
      LIMIT 1
    `, [sub.user_id]);

    if (!goals.length) {
      console.log(`[push-cron] User ${sub.user_id} has no upcoming goals — skipping`);
      continue;
    }

    const goal = goals[0];
    const daysUntil = Math.ceil((new Date(goal.goal_date) - new Date()) / (1000 * 60 * 60 * 24));
    const daysLabel = daysUntil === 1 ? '1 day' : `${daysUntil} days`;

    await sendPushNotifications(pool, [sub], {
      title: 'CertDrill — Study Reminder',
      body: `Time to study ${goal.topic_name} — exam in ${daysLabel}`,
      icon: '/logo192.png',
      badge: '/favicon.ico',
      data: {
        url: `/study?domain=${goal.domain_id}&group=${goal.group_id}&topic=${goal.topic_id}`,
      },
    });
  }
}

module.exports = sendDailyReminders;
