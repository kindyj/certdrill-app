const generateQuestion = require('./generateQuestion');
const { isGenerationPaused } = require('./generationPause');
const { scheduledCapStatus, ScheduledCapReachedError, capReachedText } = require('./scheduledGenerationCount');
const { TOPIC_TARGET_SQL, TOPIC_LIVE_QUESTIONS_JOIN_SQL, TOPIC_LIVE_QUESTION_COUNT_SQL } = require('./topicTarget');

let isRunning = false;

async function generateLowestCountQuestion(pool) {
    // Pause switch (./generationPause.js). Checked before the isRunning latch
    // and before any query, so a paused tick touches nothing and logs one line.
    if (isGenerationPaused()) {
        console.log('[lowest-count-cron] Skipping — question generation is paused (QUESTION_GENERATION_PAUSED)');
        return;
    }

    // Daily cap for the scheduled jobs (./scheduledGenerationCount.js). Second, after
    // the pause, and also above the latch: a tick over the cap must leave it clear.
    const cap = await scheduledCapStatus(pool);
    if (cap?.reached) {
        console.log(`[lowest-count-cron] Skipping — ${capReachedText(cap)}`);
        return;
    }

    if (isRunning) {
        console.log('[lowest-count-cron] Skipping — previous run still in progress');
        return;
    }
    isRunning = true;

    try {
        // Top 5 topics with the fewest questions, excluding completed topics.
        // Target semantics (including what 0 means) live in ./topicTarget.
        const { rows } = await pool.query(`
            SELECT t.id, t.name, ${TOPIC_LIVE_QUESTION_COUNT_SQL} AS question_count
            FROM topics t
            ${TOPIC_LIVE_QUESTIONS_JOIN_SQL}
            WHERE t.deleted_at IS NULL
            GROUP BY t.id, t.name, t.expected_exam_questions
            HAVING ${TOPIC_LIVE_QUESTION_COUNT_SQL} < ${TOPIC_TARGET_SQL}
            ORDER BY question_count ASC
            LIMIT 5
        `);

        if (rows.length === 0) {
            console.log('[lowest-count-cron] All topics are at or above their question target');
            return;
        }

        // Try each candidate in lowest-count order; skip on too_similar, throw on anything else
        for (const topic of rows) {
            try {
                await generateQuestion(pool, topic.id, { source: 'cron_lowest_count' });
                console.log(`[lowest-count-cron] Generated question for "${topic.name}" (now ${topic.question_count + 1} questions)`);
                return;
            } catch (err) {
                // The cap filled after the check above: another job took the last
                // slot, or an earlier too_similar attempt in this run used it.
                if (err instanceof ScheduledCapReachedError) {
                    console.log(`[lowest-count-cron] Skipping — ${capReachedText(err)}`);
                    return;
                }
                if (err.message === 'too_similar') {
                    console.log(`[lowest-count-cron] too_similar for "${topic.name}", trying next topic`);
                    continue;
                }
                if (err.constructor?.name === 'APIConnectionTimeoutError' || err.code === 'ETIMEDOUT') {
                    console.warn(`[lowest-count-cron] OpenAI timeout for "${topic.name}" — skipping this run`);
                    return;
                }
                if (err.status === 429 || err.status === 402 || err.status === 401 || err.status === 403) {
                    console.warn(`[lowest-count-cron] OpenAI billing/auth error (HTTP ${err.status}) for "${topic.name}" — skipping this run`);
                    return;
                }
                console.error(`[lowest-count-cron] Unexpected error for "${topic.name}": ${err.message}`);
                throw err;
            }
        }

        console.log('[lowest-count-cron] All candidates returned too_similar — skipping this run');
    } finally {
        isRunning = false;
    }
}

module.exports = generateLowestCountQuestion;
