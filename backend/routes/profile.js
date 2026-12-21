const express = require('express');
const resolveUser = require('../middleware/resolveUser');

// Every day on this page (study days, today's confidence, the streak, the history
// chart) runs from midnight to midnight in the time zone saved on the user
// (`users.time_zone`, an IANA name the browser reported). A user with none saved
// has UTC days. A zone name rather than an offset, so daylight saving is applied
// by the database for each answer's own date.
//
// `answered_at` is a timestamp without time zone holding UTC, so it is read as UTC
// first and then converted. Every query that uses these has the user's id as $1.
const USER_TIME_ZONE = `COALESCE((SELECT time_zone FROM users WHERE id = $1), 'UTC')`;
const localDate = (column) => `(${column} AT TIME ZONE 'UTC' AT TIME ZONE ${USER_TIME_ZONE})::date`;
const LOCAL_TODAY = `(NOW() AT TIME ZONE ${USER_TIME_ZONE})::date`;

module.exports = (pool) => {
  const router = express.Router();

  // GET profile stats for the logged-in user
  router.get('/profile/stats', async (req, res) => {
    try {
      const userId = await resolveUser(req, pool);

      const [statsResult, certsResult, goalsResult, confidenceResult, todayConfidenceResult, streakResult] = await Promise.all([
        pool.query(`
          SELECT
            COUNT(*) as total_answered,
            SUM(CASE WHEN is_correct = true THEN 1 ELSE 0 END) as total_correct,
            COUNT(DISTINCT ${localDate('answered_at')}) as study_days
          FROM user_answers
          WHERE user_id = $1
        `, [userId]),

        // Per-topic accuracy, on a FIRST-ATTEMPT basis.
        //
        // This was COUNT(*) over user_answers, which counts answer *attempts*, not
        // questions: there is no unique constraint on (user_id, question_id), the answer
        // route is a bare append, and the study loop deliberately re-serves questions you
        // have already seen ordered by lowest confidence — so the question you keep
        // getting WRONG is the one served back first, and attempts pile up precisely on
        // your failures. Ranking Focus Areas on that inverts it: one question missed five
        // times reads as "5 answered, 0%" and outranks a topic with 40 questions at 45% —
        // which is exactly the recommendation the minimum-answered floor exists to prevent.
        //
        // DISTINCT ON keeps each question's earliest answer, so `questions_answered` is a
        // count of distinct questions and `correct` is how many were right first time. That
        // is also the basis the accuracy chart uses, so the two numbers on this page now
        // agree rather than contradicting each other.
        //
        // `last_studied` stays a MAX over ALL answers, not first attempts: the Topics grid
        // orders by it and labels it "3d ago", and both mean *when did I last study this*.
        //
        // group_id / domain_id are carried so the client can deep-link a topic into the
        // Study page — that handoff writes all three ids to localStorage, and this query
        // selected none of them. Mirrors the join the goals query below already does.
        pool.query(`
          WITH first_attempts AS (
            SELECT DISTINCT ON (tq.topic_id, ua.question_id)
                   ua.question_id, ua.is_correct, tq.topic_id, tq.origin_topic_id
            FROM user_answers ua
            JOIN topic_questions tq ON tq.question_id = ua.question_id
            WHERE ua.user_id = $1
            ORDER BY tq.topic_id, ua.question_id, ua.answered_at ASC
          ),
          last_seen AS (
            SELECT tq.topic_id, MAX(ua.answered_at) AS last_studied
            FROM user_answers ua
            JOIN topic_questions tq ON tq.question_id = ua.question_id
            WHERE ua.user_id = $1
            GROUP BY tq.topic_id
          )
          SELECT
            t.id as topic_id,
            t.name as topic_name,
            t.vendor,
            t.group_id,
            gr.domain_id,
            COUNT(*) as questions_answered,
            SUM(CASE WHEN fa.is_correct = true THEN 1 ELSE 0 END) as correct,
            ls.last_studied,
            COUNT(*) FILTER (WHERE fa.origin_topic_id <> t.id) as shared_answered,
            (SELECT COUNT(*) FROM topic_questions tq2 WHERE tq2.topic_id = t.id) as question_count
          FROM first_attempts fa
          JOIN topics t ON t.id = fa.topic_id
          JOIN last_seen ls ON ls.topic_id = t.id
          LEFT JOIN groups gr ON gr.id = t.group_id
          GROUP BY t.id, t.name, t.vendor, t.group_id, gr.domain_id, ls.last_studied
          ORDER BY ls.last_studied DESC
        `, [userId]),

        pool.query(`
          SELECT g.*, t.name as topic_name, t.vendor, t.id as topic_id,
                 t.group_id, gr.domain_id
          FROM goals g
          LEFT JOIN topics t ON t.id = g.topic
          LEFT JOIN groups gr ON gr.id = t.group_id
          WHERE g.user_id = $1
          ORDER BY g.goal_date ASC
        `, [userId]),

        // Confidence per topic, on a per-QUESTION basis (MAX confidence per question,
        // then summed). user_answers is attempt-level — there is no unique constraint on
        // (user_id, question_id), the answer route is a bare append, and the study loop
        // re-serves questions you have already seen ordered by lowest confidence — so a
        // flat SUM(ua.confidence) counted every re-answer again and let a topic's
        // confidence_total sail past its question_count*3 cap. MAX-per-question mirrors the
        // study loop (questions.js:11,61 rank on MAX(confidence) GROUP BY question_id) and
        // StudyPage's pace bar, so Profile and Study finally agree. See #59.
        // (MAX keeps a mastered-then-forgotten question counted at its peak — the lapse
        //  overstatement is real but is tracked separately as #28, not this fix.)
        pool.query(`
          SELECT topic_id, COALESCE(SUM(q_conf), 0) as confidence_total
          FROM (
            SELECT tq.topic_id, MAX(ua.confidence) AS q_conf
            FROM user_answers ua
            JOIN topic_questions tq ON tq.question_id = ua.question_id
            WHERE ua.user_id = $1 AND ua.confidence IS NOT NULL
            GROUP BY tq.topic_id, ua.question_id
          ) per_q
          GROUP BY topic_id
        `, [userId]),

        // Same per-question MAX basis, scoped to today. Not currently rendered by the
        // client, but fixed alongside confidence_total so the two never disagree if a
        // future caller uses it. See #59.
        pool.query(`
          SELECT topic_id, COALESCE(SUM(q_conf), 0) as today_confidence
          FROM (
            SELECT tq.topic_id, MAX(ua.confidence) AS q_conf
            FROM user_answers ua
            JOIN topic_questions tq ON tq.question_id = ua.question_id
            WHERE ua.user_id = $1 AND ua.confidence IS NOT NULL
              AND ${localDate('ua.answered_at')} = ${LOCAL_TODAY}
            GROUP BY tq.topic_id, ua.question_id
          ) per_q
          GROUP BY topic_id
        `, [userId]),

        // Consecutive-day study streak, by the gaps-and-islands trick: subtracting a
        // dense row number from an ordered set of dates gives every run of consecutive
        // days the same constant, so grouping on it collapses each run to one row.
        //
        // Days are the user's local days (see USER_TIME_ZONE above), the same days as
        // `study_days` and today's confidence, so the page never contradicts itself.
        //
        // A run counts as *current* only if it reaches today or yesterday. Yesterday is
        // included deliberately: a streak that dies at midnight, before the user has had
        // any chance to study today, reads as a bug. At most one run can satisfy that —
        // two runs both ending within a day of each other would be one run.
        pool.query(`
          WITH days AS (
            SELECT DISTINCT ${localDate('answered_at')} AS d
            FROM user_answers
            WHERE user_id = $1
          ),
          grouped AS (
            SELECT d, d - (ROW_NUMBER() OVER (ORDER BY d))::int AS grp
            FROM days
          ),
          runs AS (
            SELECT grp, COUNT(*) AS len, MAX(d) AS last_day
            FROM grouped
            GROUP BY grp
          )
          SELECT
            COALESCE(MAX(len), 0)::int AS longest_streak,
            COALESCE(MAX(len) FILTER (WHERE last_day >= ${LOCAL_TODAY} - 1), 0)::int AS current_streak
          FROM runs
        `, [userId]),
      ]);

      const confidenceByTopic = {};
      for (const row of confidenceResult.rows) {
        confidenceByTopic[row.topic_id] = parseInt(row.confidence_total, 10);
      }

      const todayConfidenceByTopic = {};
      for (const row of todayConfidenceResult.rows) {
        todayConfidenceByTopic[row.topic_id] = parseInt(row.today_confidence, 10);
      }

      const topicMeta = {};
      for (const row of certsResult.rows) {
        topicMeta[row.topic_id] = {
          question_count: parseInt(row.question_count, 10),
          confidence_total: confidenceByTopic[row.topic_id] || 0,
        };
      }

      const topics = certsResult.rows.map(r => ({
        ...r,
        question_count: parseInt(r.question_count, 10),
        confidence_total: confidenceByTopic[r.topic_id] || 0,
      }));

      const goals = goalsResult.rows.map(r => {
        const meta = topicMeta[r.topic_id] || { question_count: 0, confidence_total: 0 };
        return {
          ...r,
          question_count: meta.question_count,
          confidence_total: meta.confidence_total,
          target_confidence: meta.question_count * 3,
          today_confidence: todayConfidenceByTopic[r.topic_id] || 0,
        };
      });

      res.json({
        stats: {
          ...statsResult.rows[0],
          current_streak: 0,
          longest_streak: 0,
          ...streakResult.rows[0],
        },
        topics,
        goals,
      });
    } catch (error) {
      console.error('Error fetching profile stats:', error);
      res.status(500).json({ error: 'Database query error' });
    }
  });

  // How many days the history charts cover, inclusive of today. 7 was too short to read
  // as a curve — an accuracy series needs enough points to show a trend rather than a
  // zigzag. The window is returned to the client (see `window` in the response) instead
  // of being duplicated as a constant on both sides: the seeded first point is pinned to
  // this exact date, so a client that computed its own range from a stale constant would
  // silently drop it off the left edge of the chart.
  const HISTORY_WINDOW_DAYS = 30;

  // Serves BOTH series behind the Progress-over-time charts. Path is unchanged and the
  // payload is purely additive (`data` is untouched, `accuracy` and `window` are new), so
  // a frontend/backend deploy-order skew degrades rather than breaking.
  router.get('/profile/confidence-history', async (req, res) => {
    try {
      const userId = await resolveUser(req, pool);

      // Shared by both queries: every answer this user has ever given, once for each
      // topic that serves the question (one topic, unless the question is shared
      // through a subtopic). Everything downstream is therefore per (topic, question).
      // `local_day` is the user's day the answer fell on, and the window ends on the
      // user's today, so the chart's days are the same days as the stats above.
      const answersCte = `
        window_start AS (
          SELECT (${LOCAL_TODAY} - ($2::int - 1))::date AS ws
        ),
        answers AS (
          SELECT ua.question_id, ua.answered_at, ${localDate('ua.answered_at')} AS local_day,
                 ua.is_correct, ua.confidence,
                 t.id AS topic_id, t.name AS topic_name
          FROM user_answers ua
          JOIN topic_questions tq ON tq.question_id = ua.question_id
          JOIN topics   t ON t.id = tq.topic_id
          WHERE ua.user_id = $1
        )
      `;

      const [confidenceRes, accuracyRes, windowRes] = await Promise.all([
        // Cumulative confidence, on a per-QUESTION basis. Confidence is an optional second
        // click, so this still counts only the rows that have one — but user_answers is
        // attempt-level, so the old flat SUM(confidence) added every re-answer again and
        // let the cumulative curve climb past the question_count*3 cap (#59). Instead of a
        // daily sum of raw confidence, each day contributes the INCREASE in each question's
        // running-max confidence: the series still accumulates to the same MAX-per-question
        // total as /profile/stats' confidence_total, and it stays monotonic — a lapse
        // (confidence dropping on a re-answer) adds 0, never a negative dip that would read
        // as a regression. per_q_increment must be its own CTE because a window function
        // cannot be nested inside the SUM() aggregate of all_daily.
        pool.query(`
          WITH ${answersCte},
          per_q_daily AS (
            SELECT question_id, topic_id, topic_name,
                   local_day         AS day,
                   MAX(confidence)   AS day_max
            FROM answers
            WHERE confidence IS NOT NULL
            GROUP BY question_id, topic_id, topic_name, local_day
          ),
          per_q_increment AS (
            SELECT topic_id, topic_name, day,
                   GREATEST(0, day_max - COALESCE(
                     MAX(day_max) OVER (PARTITION BY topic_id, question_id ORDER BY day
                       ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0)) AS inc
            FROM per_q_daily
          ),
          all_daily AS (
            SELECT topic_id, topic_name, day::text AS day,
                   SUM(inc) AS daily_confidence
            FROM per_q_increment
            GROUP BY topic_id, topic_name, day
          ),
          seed AS (
            SELECT topic_id, topic_name,
                   (SELECT ws::text FROM window_start) AS day,
                   SUM(daily_confidence) AS daily_confidence
            FROM all_daily
            WHERE day < (SELECT ws::text FROM window_start)
            GROUP BY topic_id, topic_name
          ),
          in_window AS (
            SELECT topic_id, topic_name, day, daily_confidence
            FROM all_daily
            WHERE day >= (SELECT ws::text FROM window_start)
          ),
          combined AS (
            SELECT topic_id, topic_name, day, SUM(daily_confidence) AS daily_confidence
            FROM (SELECT * FROM seed UNION ALL SELECT * FROM in_window) u
            GROUP BY topic_id, topic_name, day
          ),
          cumulative AS (
            SELECT topic_id, topic_name, day,
                   SUM(daily_confidence) OVER (
                     PARTITION BY topic_id ORDER BY day
                     ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
                   ) AS running_total
            FROM combined
          )
          SELECT topic_id, topic_name, day, running_total
          FROM cumulative
          WHERE day >= (SELECT ws::text FROM window_start)
          ORDER BY topic_id, day
        `, [userId, HISTORY_WINDOW_DAYS]),

        // Accuracy — FIRST ATTEMPTS ONLY. The study loop deliberately re-serves questions
        // you have already seen, ordered by lowest confidence, and a second look at a
        // question is easier than the first. Counting repeats would make accuracy drift
        // upward with zero learning, which is exactly the illusion this chart exists to
        // dispel. DISTINCT ON keeps the earliest answer per question.
        //
        // Raw daily counts are returned rather than a percentage: with 1-3 answers on a
        // typical day, a daily percentage is 0/50/100 noise. The client accumulates them
        // into a running ratio. Pre-window history is folded into the first in-window day
        // (same seed trick as confidence) so that running ratio starts from the truth
        // rather than from zero.
        pool.query(`
          WITH ${answersCte},
          first_attempts AS (
            SELECT DISTINCT ON (topic_id, question_id)
                   question_id, topic_id, topic_name, local_day, is_correct
            FROM answers
            ORDER BY topic_id, question_id, answered_at ASC
          ),
          all_daily AS (
            SELECT topic_id, topic_name,
                   local_day::text AS day,
                   COUNT(*)                                     AS answered,
                   SUM(CASE WHEN is_correct THEN 1 ELSE 0 END)  AS correct
            FROM first_attempts
            GROUP BY topic_id, topic_name, local_day
          ),
          seed AS (
            SELECT topic_id, topic_name,
                   (SELECT ws::text FROM window_start) AS day,
                   SUM(answered) AS answered, SUM(correct) AS correct
            FROM all_daily
            WHERE day < (SELECT ws::text FROM window_start)
            GROUP BY topic_id, topic_name
          ),
          in_window AS (
            SELECT topic_id, topic_name, day, answered, correct
            FROM all_daily
            WHERE day >= (SELECT ws::text FROM window_start)
          )
          SELECT topic_id, topic_name, day,
                 SUM(answered)::int AS answered,
                 SUM(correct)::int  AS correct
          FROM (SELECT * FROM seed UNION ALL SELECT * FROM in_window) u
          GROUP BY topic_id, topic_name, day
          ORDER BY topic_id, day
        `, [userId, HISTORY_WINDOW_DAYS]),

        pool.query(
          `SELECT (${LOCAL_TODAY} - ($2::int - 1))::text AS start, ${LOCAL_TODAY}::text AS "end"`,
          [userId, HISTORY_WINDOW_DAYS]
        ),
      ]);

      // Topic universe is driven by the accuracy rows, not the confidence rows. Every
      // answer produces an accuracy row but only some produce a confidence row, so a user
      // who never clicks the Low/Medium/High buttons used to get an empty chart and no
      // way to know why. They now get a real curve.
      const byTopic = {};
      const topicFor = (row) => {
        if (!byTopic[row.topic_id]) {
          byTopic[row.topic_id] = {
            topic_id: row.topic_id,
            topic_name: row.topic_name,
            data: [],
            accuracy: [],
          };
        }
        return byTopic[row.topic_id];
      };

      for (const row of accuracyRes.rows) {
        topicFor(row).accuracy.push({ day: row.day, answered: row.answered, correct: row.correct });
      }
      for (const row of confidenceRes.rows) {
        topicFor(row).data.push({ day: row.day, running_total: parseInt(row.running_total, 10) });
      }

      res.json({
        window: windowRes.rows[0],
        topics: Object.values(byTopic),
      });
    } catch (error) {
      console.error('Error fetching confidence history:', error);
      res.status(500).json({ error: 'Database query error' });
    }
  });

  return router;
};
