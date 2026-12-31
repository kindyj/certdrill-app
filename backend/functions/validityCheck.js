// validityCheck.js — checks the question that has gone longest without a check.

const { ClaudeCallError } = require('./claude');
const { reviewQuestion } = require('./reviewQuestion');

const DEADLINE_MS = 120 * 1000;

/**
 * @param {object} pool - pg Pool
 * @param {object} [options]
 * @param {number[]} [options.skip] - ids to leave out, because their check failed earlier in this run
 * @returns {Promise<{questionId: number, outcome: 'passed'|'withdrawn'|'no_answer'|'failed'}|null>}
 *   null when no question is due. `no_answer`: the provider answered, without a verdict.
 *   `failed`: the provider did not answer. Both leave the question unchanged and the oldest.
 */
async function validityCheck(pool, { skip = [] } = {}) {
    const { rows } = await pool.query(`
        SELECT q.question_text, q.correct_answer, q.id, q.last_validated, t.name AS topic_name
        FROM questions q
        JOIN topics t ON t.id = q.topic_id
        WHERE q.deleted_at IS NULL
          AND (q.last_validated < NOW() - INTERVAL '90 days' OR q.last_validated IS NULL)
          AND q.id <> ALL($1::int[])
        ORDER BY q.last_validated LIMIT 1
    `, [skip]);
    if (rows.length === 0) return null;
    const question = rows[0];

    let review;
    try {
        review = await reviewQuestion(question, { caller: 'validityCheck', deadlineMs: DEADLINE_MS });
    } catch (error) {
        console.error(`[validity-cron] no verdict on question ${question.id}:`, error.message);
        const answered = error instanceof ClaudeCallError && error.code !== 'timeout';
        return { questionId: question.id, outcome: answered ? 'no_answer' : 'failed' };
    }
    const { result, passed, docsUrl } = review;

    if (passed) {
        if (docsUrl) await pool.query('UPDATE questions SET last_validated = NOW(), docs_url = $2 WHERE id = $1', [question.id, docsUrl]);
        else await pool.query('UPDATE questions SET last_validated = NOW() WHERE id = $1', [question.id]);
        console.log(`[validity-cron] question ${question.id} passed${docsUrl ? ' (docs_url set)' : ''}`);
        return { questionId: question.id, outcome: 'passed' };
    }

    // Soft-delete: hide the question, do NOT destroy it, and do NOT touch
    // user_answers. A failing score must not move any user's streak, accuracy, or
    // answered count (issue #61). The original text and answer go into the feedback
    // row, with the model's answer, so a wrong call is fully recoverable.
    await pool.query(
        'UPDATE questions SET deleted_at = NOW(), last_validated = NOW() WHERE id = $1 AND deleted_at IS NULL',
        [question.id]
    );
    console.log(`[validity-cron] question ${question.id} scored ${result.Answer_validity}/100 — soft-deleted`);
    await pool.query(
        `INSERT INTO feedback (user_id, type, message, metadata) VALUES (NULL, 'question_validity', $1, $2)`,
        [
            `Validity cron soft-deleted question #${question.id} (${question.topic_name}): score ${result.Answer_validity}/100`,
            JSON.stringify({
                question_id: question.id,
                topic_name: question.topic_name,
                ...result,
                original_question_text: question.question_text,
                original_correct_answer: question.correct_answer,
            }),
        ]
    );
    return { questionId: question.id, outcome: 'withdrawn' };
}

module.exports = validityCheck;
