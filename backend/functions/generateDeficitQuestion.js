const generateQuestion = require('./generateQuestion');
const { isGenerationPaused } = require('./generationPause');
const { scheduledCapStatus, ScheduledCapReachedError, capReachedText } = require('./scheduledGenerationCount');
const { TOPIC_DEFICIT_SQL } = require('./topicTarget');

let isRunning = false;

async function generateDeficitQuestion(pool) {
    // Pause switch (./generationPause.js). Checked before the isRunning latch
    // and before any query, so a paused tick touches nothing and logs one line.
    if (isGenerationPaused()) {
        console.log('[deficit-cron] Skipping — question generation is paused (QUESTION_GENERATION_PAUSED)');
        return;
    }

    // Daily cap for the scheduled jobs (./scheduledGenerationCount.js). Second, after
    // the pause, and also above the latch: a tick over the cap must leave it clear.
    const cap = await scheduledCapStatus(pool);
    if (cap?.reached) {
        console.log(`[deficit-cron] Skipping — ${capReachedText(cap)}`);
        return;
    }

    if (isRunning) {
        console.log('[deficit-cron] Skipping — previous run still in progress');
        return;
    }
    isRunning = true;

    try {
        // Top 5 topics with the biggest deficit. Target semantics (including what
        // 0 means, and why there is no `expected_exam_questions > 0` filter here)
        // live in ./topicTarget.
        const { rows } = await pool.query(`
            SELECT t.id, t.name,
                   ${TOPIC_DEFICIT_SQL} AS deficit
            FROM topics t
            LEFT JOIN questions q ON q.topic_id = t.id AND q.deleted_at IS NULL
            WHERE t.deleted_at IS NULL
            GROUP BY t.id, t.name, t.expected_exam_questions
            HAVING ${TOPIC_DEFICIT_SQL} > 0
            ORDER BY deficit DESC
            LIMIT 5
        `);

        if (rows.length === 0) {
            console.log('[deficit-cron] All configured topics are at or above their question limit');
            return;
        }

        // Try each candidate in deficit order; skip on too_similar, throw on anything else
        for (const topic of rows) {
            try {
                await generateQuestion(pool, topic.id, { source: 'cron_deficit' });
                console.log(`[deficit-cron] Generated question for "${topic.name}" (deficit now ${topic.deficit - 1})`);
                return;
            } catch (err) {
                // The cap filled after the check above: another job took the last
                // slot, or an earlier too_similar attempt in this run used it.
                if (err instanceof ScheduledCapReachedError) {
                    console.log(`[deficit-cron] Skipping — ${capReachedText(err)}`);
                    return;
                }
                if (err.message === 'too_similar') {
                    console.log(`[deficit-cron] too_similar for "${topic.name}", trying next topic`);
                    continue;
                }
                if (err.constructor?.name === 'APIConnectionTimeoutError' || err.code === 'ETIMEDOUT') {
                    console.warn(`[deficit-cron] OpenAI timeout for "${topic.name}" — skipping this run`);
                    return;
                }
                if (err.status === 429 || err.status === 402 || err.status === 401 || err.status === 403) {
                    console.warn(`[deficit-cron] OpenAI billing/auth error (HTTP ${err.status}) for "${topic.name}" — skipping this run`);
                    return;
                }
                console.error(`[deficit-cron] Unexpected error for "${topic.name}": ${err.message}`);
                throw err;
            }
        }

        console.log('[deficit-cron] All candidates returned too_similar — skipping this run');
    } finally {
        isRunning = false;
    }
}

module.exports = generateDeficitQuestion;
