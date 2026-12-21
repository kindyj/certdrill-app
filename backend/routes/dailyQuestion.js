// dailyQuestion.js

const generateQuestion = require('../functions/generateQuestion');
const { isGenerationPaused } = require('../functions/generationPause');
const { getScheduledDailyCap } = require('../functions/scheduledGenerationCap');
const { scheduledCapStatus, ScheduledCapReachedError, capReachedText } = require('../functions/scheduledGenerationCount');

/**
 * Picks a random topic and generates a new question for it.
 * Called by the midnight UTC cron job.
 *
 * Note what a pause means HERE: GET /api/daily-question below serves the newest
 * live question (ORDER BY q.id DESC), so with every generator paused the public
 * homepage keeps showing the same question until generation resumes. That is the
 * expected, visible consequence of the pause — not a bug to "fix" by exempting
 * this cron.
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
            console.log(`[daily-question-cron] Skipping — ${capReachedText(err)}`);
            return;
        }
        throw err;
    }
    console.log(`Daily question generated for topic ${rows[0].id}`);
}

/**
 * Registers the public GET /api/daily-question endpoint.
 * MUST be called before app.use('/api', auth) in server.js.
 */
function setupDailyQuestion(app, pool) {
    app.get('/api/daily-question', async (req, res) => {
        try {
            const result = await pool.query(`
                SELECT q.id, q.question_text, q.options, q.correct_answer, q.explanation,
                       q.difficulty, q.importance, q.incorrect_explanations, q.docs_url,
                       t.name AS topic_name, g.name AS group_name, d.name AS domain_name
                FROM questions q
                JOIN topics t ON t.id = q.topic_id
                JOIN groups g ON g.id = t.group_id
                JOIN domains d ON d.id = g.domain_id
                WHERE q.deleted_at IS NULL   -- issue #61: don't serve a soft-deleted question publicly
                ORDER BY q.id DESC
                LIMIT 1
            `);
            if (result.rows.length === 0) return res.json(null);
            const row = result.rows[0];
            row.options = typeof row.options === 'string' ? JSON.parse(row.options) : row.options;
            row.incorrect_explanations = typeof row.incorrect_explanations === 'string'
                ? JSON.parse(row.incorrect_explanations) : row.incorrect_explanations;
            // The homepage prints "New question generated every day" beside this.
            // While the switch is on that is simply untrue, and this is a PUBLIC,
            // unauthenticated page with no other channel to learn it from.
            // The promise is made by the scheduled jobs, so a daily cap of 0 (or a
            // value that does not parse, which reads as 0) breaks it the same way.
            row.generation_paused = isGenerationPaused() || getScheduledDailyCap() === 0;
            return res.json(row);
        } catch (err) {
            console.error('Error fetching daily question:', err);
            res.status(500).json({ error: 'Failed to load daily question.' });
        }
    });
}

module.exports = { setupDailyQuestion, generateTodayQuestion };
