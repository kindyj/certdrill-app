// dailyQuestion.js

const generateQuestion = require('../functions/generateQuestion');
const { isGenerationPaused } = require('../functions/generationPause');
const { getScheduledDailyCap } = require('../functions/scheduledGenerationCap');
const { scheduledCapStatus, ScheduledCapReachedError, capReachedText, logScheduledSkip } = require('../functions/scheduledGenerationCount');

/**
 * Picks a random topic and generates a new question for it.
 * Called by the midnight UTC cron job.
 *
 * The question it makes joins the bank like any other. GET /api/daily-question
 * below chooses from the whole bank and does not depend on this job running.
 */
async function generateTodayQuestion(pool) {
    if (isGenerationPaused()) {
        console.log('[daily-question-cron] Skipping — question generation is paused (QUESTION_GENERATION_PAUSED)');
        return;
    }

    // Daily cap for the scheduled jobs (../functions/scheduledGenerationCount.js),
    // checked second, after the pause. This job shares the cap with the three
    // gap-filling jobs, and the deficit job also fires at 00:00.
    const cap = await scheduledCapStatus(pool);
    if (cap?.reached) {
        console.log(`[daily-question-cron] Skipping — ${capReachedText(cap)}`);
        return;
    }

    const { rows } = await pool.query('SELECT id FROM topics WHERE deleted_at IS NULL ORDER BY RANDOM() LIMIT 1');
    try {
        await generateQuestion(pool, rows[0].id, { source: 'cron_daily' });
    } catch (err) {
        // Another job took the last slot after the check above.
        if (err instanceof ScheduledCapReachedError) {
            logScheduledSkip('daily-question-cron', err);
            return;
        }
        throw err;
    }
    console.log(`Daily question generated for topic ${rows[0].id}`);
}

/**
 * The day's question: one live question from the bank, the same for everyone
 * all UTC day.
 *
 * Each live question in a live topic is ranked by a hash of the date and its id,
 * and the first in that ranking is the day's question. A question's rank depends
 * only on the date and its own id, never on which other questions exist, so:
 *   - withdrawing any other question leaves the day's question in place;
 *   - withdrawing the day's question moves everyone to the next in the ranking;
 *   - a question added during the day replaces it only if the new one ranks
 *     first for that date, which with N questions in the bank is 1 chance in N+1.
 *     Ruling that out too would need a record of what existed when the day began,
 *     and `questions` has no creation time.
 * The topic checked, and named in the response, is the question's own
 * (`topic_id`), not one that shares it through a subtopic.
 */
const DAILY_QUESTION_SQL = `
    SELECT q.id, q.question_text, q.options, q.correct_answer, q.explanation,
           q.difficulty, q.importance, q.incorrect_explanations, q.docs_url,
           t.name AS topic_name, g.name AS group_name, d.name AS domain_name
    FROM questions q
    JOIN topics t ON t.id = q.topic_id
    JOIN groups g ON g.id = t.group_id
    JOIN domains d ON d.id = g.domain_id
    WHERE q.deleted_at IS NULL
      AND t.deleted_at IS NULL
    ORDER BY sha256(convert_to($1::text || ':' || q.id::text, 'UTF8'))
    LIMIT 1
`;

/** The UTC calendar date of `now`, as YYYY-MM-DD. */
const utcDate = (now) => now.toISOString().slice(0, 10);

/**
 * Registers the public GET /api/daily-question endpoint.
 * MUST be called before app.use('/api', auth) in server.js.
 */
function setupDailyQuestion(app, pool) {
    app.get('/api/daily-question', async (req, res) => {
        try {
            const result = await pool.query(DAILY_QUESTION_SQL, [utcDate(new Date())]);
            if (result.rows.length === 0) return res.json(null);
            const row = result.rows[0];
            row.options = typeof row.options === 'string' ? JSON.parse(row.options) : row.options;
            row.incorrect_explanations = typeof row.incorrect_explanations === 'string'
                ? JSON.parse(row.incorrect_explanations) : row.incorrect_explanations;
            // True while generation is paused, or the scheduled jobs' daily cap is 0
            // (or a value that does not parse, which reads as 0). The day's question
            // comes from the bank either way, so the homepage no longer reads this;
            // it stays so the response keeps its shape.
            row.generation_paused = isGenerationPaused() || getScheduledDailyCap() === 0;
            return res.json(row);
        } catch (err) {
            console.error('Error fetching daily question:', err);
            res.status(500).json({ error: 'Failed to load daily question.' });
        }
    });
}

module.exports = { setupDailyQuestion, generateTodayQuestion };
