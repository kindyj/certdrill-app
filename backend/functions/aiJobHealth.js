// aiJobHealth.js — whether the scheduled AI jobs still produce anything.
//
// Both answers come from what the jobs leave in the database, never from memory: the
// app is restarted and put to sleep, and a job that never started has nothing to say.
//   generation - the last scheduled call that stored a question. generateQuestion
//                writes an ai_usage row with STORED_ENDPOINT for it, because the
//                questions table records no creation time.
//   review     - the last nightly run that gave a verdict, while any question is due.
//                ./nightlyValidityCheck.js writes a row with REVIEWED_ENDPOINT for it.
//                questions.last_validated cannot say: a new question gets the time it
//                was added, and the admin's check stamps it too.
// Each runs at least once a day, so MAX_SILENCE_HOURS without a result means two
// nights in a row were missed.

const { isGenerationPaused } = require('./generationPause');
const { getScheduledDailyCap } = require('./scheduledGenerationCap');

/** ai_usage.endpoint of the row that records "a scheduled call stored a question". Not a call. */
const STORED_ENDPOINT = 'question_stored';

/** ai_usage.endpoint of the row that records "a nightly run gave a verdict". Not a call. */
const REVIEWED_ENDPOINT = 'question_reviewed';

const MAX_SILENCE_HOURS = 60;

// How long one reading is reused, so a caller asking often does not query each time.
const REUSE_MS = 60 * 1000;

const HEALTH_SQL = `
    SELECT stored.at AS last_stored,
           COALESCE(stored.at > NOW() - $2 * INTERVAL '1 hour', FALSE) AS generation_ok,
           reviewed.at AS last_reviewed,
           (COALESCE(reviewed.at > NOW() - $2 * INTERVAL '1 hour', FALSE) OR NOT EXISTS (
               SELECT 1 FROM questions
               WHERE deleted_at IS NULL
                 AND (last_validated IS NULL OR last_validated < NOW() - INTERVAL '90 days')
           )) AS review_ok
    FROM (SELECT MAX(created_at) AS at FROM ai_usage WHERE user_id IS NULL AND endpoint = $1) stored,
         (SELECT MAX(created_at) AS at FROM ai_usage WHERE user_id IS NULL AND endpoint = $3) reviewed`;

/**
 * @param {object} pool - pg Pool
 * @returns {() => Promise<{generation: string, review: string, lastStored: Date|null, lastReviewed: Date|null}>}
 *   generation: running | paused | off (a daily cap of 0) | stopped | unknown
 *   review:     running | stopped | unknown
 *   It never rejects: a reading that failed is `unknown`, and is not reused.
 */
function createAiJobHealth(pool, { clock = Date.now } = {}) {
    let reading = null; // { at, promise }

    const read = () => {
        if (reading && clock() - reading.at < REUSE_MS) return reading.promise;
        const current = { at: clock(), promise: pool.query(HEALTH_SQL, [STORED_ENDPOINT, MAX_SILENCE_HOURS, REVIEWED_ENDPOINT]).then(({ rows }) => rows[0]) };
        reading = current;
        current.promise.catch(() => { if (reading === current) reading = null; });
        return current.promise;
    };

    return async () => {
        let row;
        try {
            row = await read();
        } catch (err) {
            console.error('[ai-jobs] could not read the state of the scheduled jobs:', err.message);
        }
        let generation = 'unknown';
        if (isGenerationPaused()) generation = 'paused';
        else if (getScheduledDailyCap() === 0) generation = 'off';
        else if (row) generation = row.generation_ok ? 'running' : 'stopped';

        let review = 'unknown';
        if (row) review = row.review_ok ? 'running' : 'stopped';

        return { generation, review, lastStored: row?.last_stored ?? null, lastReviewed: row?.last_reviewed ?? null };
    };
}

module.exports = { createAiJobHealth, STORED_ENDPOINT, REVIEWED_ENDPOINT, MAX_SILENCE_HOURS };
