const fs = require('fs');
const path = require('path');
const { askClaude, ClaudeCallError } = require('../functions/claude');
const { fillTemplate } = require('../functions/fillTemplate');
const { isPaywallEnabled } = require('../functions/paywallSwitch');
const { servedToday } = require('../functions/freeQuestionLimit');
const resolveUser = require('../middleware/resolveUser');
const { markPaidCallStarted } = require('../middleware/paidCall');

// The page stops waiting after 120 seconds.
const DEADLINE_MS = 110 * 1000;

const SCHEMA = {
    type: 'object',
    properties: { html: { type: 'string' } },
    required: ['html'],
    additionalProperties: false,
};

/**
 * 
 * @param {object} app - The Express application instance.
 * @param {object} pool - The database connection pool.
 */

// The largest value the questions.id column (a 32-bit integer) can hold.
const MAX_QUESTION_ID = 2147483647;

// Function
function newLabGuide(app, pool) {
    app.post('/api/labguides/chatgpt', async (req, res) => {
        const { topicAnswer, topicId, questionId } = req.body;

        if (!topicAnswer || typeof topicAnswer !== 'string' || topicAnswer.trim().length === 0) {
            return res.status(400).json({ error: 'topicAnswer is required.' });
        }
        if (topicAnswer.length > 1000) {
            return res.status(400).json({ error: 'Input too long.' });
        }
        if (questionId !== undefined && !(Number.isInteger(questionId) && questionId > 0 && questionId <= MAX_QUESTION_ID)) {
            return res.status(400).json({ error: 'questionId must be a question id.' });
        }

        try {
            // The free daily question limit (../functions/freeQuestionLimit.js): a limited
            // user gets a guide only for a question served to them today. `today` is null
            // for everyone else. The refusal is answered before anything is sent and before
            // markPaidCallStarted, so it costs nothing.
            const today = isPaywallEnabled() ? await servedToday(pool, await resolveUser(req, pool)) : null;
            if (today && questionId !== undefined && !today.servedIds.includes(questionId)) {
                return res.status(402).json(today.refusal);
            }
            // Without an id, the question is matched among the served ones only.
            const servedOnly = today !== null && questionId === undefined;

            // Fetch question context from the database
            // The page sends the question's id. With it the guide belongs to that one
            // question, which the topic must serve (its own or one shared through a
            // subtopic) or have generated. A page loaded before the id was sent still
            // identifies the question by topic and answer, as it always has.
            const result = await pool.query(questionId !== undefined
                ? `SELECT
                  q.id,
                  q.correct_answer,
                  q.question_text,
                  q.explanation,
                  q.lab_guide,
                  t.name  AS topic_name,
                  g.name  AS group_name,
                  d.name  AS domain_name
                FROM   questions q
                INNER JOIN topics  t ON t.id = $1
                INNER JOIN groups  g ON t.group_id  = g.id
                INNER JOIN domains d ON g.domain_id = d.id
                WHERE  q.id = $2
                  AND  q.deleted_at IS NULL
                  AND  (q.topic_id = $1 OR EXISTS (
                         SELECT 1 FROM topic_questions tq
                         WHERE tq.topic_id = $1 AND tq.question_id = q.id))`
                : `SELECT
                  q.question_text,
                  q.explanation,
                  q.lab_guide,
                  t.name  AS topic_name,
                  g.name  AS group_name,
                  d.name  AS domain_name
                FROM   questions q
                INNER JOIN topics  t ON q.topic_id  = t.id
                INNER JOIN groups  g ON t.group_id  = g.id
                INNER JOIN domains d ON g.domain_id = d.id
                WHERE  q.topic_id      = $1
                  AND  q.correct_answer = $2
                  AND  q.deleted_at IS NULL
                  ${servedOnly ? 'AND  q.id = ANY($3::int[])' : ''}
                LIMIT  1`,
                [topicId, questionId !== undefined ? questionId : topicAnswer, ...(servedOnly ? [today.servedIds] : [])]
            );

            if (result.rows.length === 0) {
                // No served question matches, whether or not another one does.
                if (servedOnly) return res.status(402).json(today.refusal);
                return res.status(404).json({ error: 'Topic not found' });
            }

            const row = result.rows[0];
            // The guide is written from the stored answer. The older request found
            // its question by that answer, so there the two are the same.
            const correctAnswer = questionId !== undefined ? row.correct_answer : topicAnswer;

            if (row.lab_guide) {
                return res.json({ message: 'Lab guide already exists', data: row.lab_guide });
            }

            // Import the text file containing the prompt
            const prompt = fs.readFileSync(path.join(__dirname, '..', 'prompts', 'newGuidePrompt.txt'), 'utf8');

            const filledPrompt = fillTemplate(prompt, {
                domainName: row.domain_name,
                topicName: row.topic_name,
                questionText: row.question_text,
                correctAnswer,
                explanation: row.explanation,
            });

            markPaidCallStarted(res);
            const answer = await askClaude({ caller: 'labGuide', prompt: filledPrompt, schema: SCHEMA, deadlineMs: DEADLINE_MS });
            const guide = answer.html.trim();
            if (!guide) throw new ClaudeCallError('unusable', 'an empty lab guide');

            // Update the database table questions with the new lab guide
            const updateResult = questionId !== undefined
                ? await pool.query(
                    'UPDATE questions SET lab_guide = $1 WHERE id = $2 RETURNING *',
                    [guide, questionId]
                )
                : await pool.query(
                    'UPDATE questions SET lab_guide = $1 WHERE topic_id = $2 AND correct_answer = $3 RETURNING *',
                    [guide, topicId, topicAnswer]
                );

            if (updateResult.rows.length > 0) {
                return res.json({ message: 'Lab guide added successfully', data: guide });
            } else {
                return res.json({ message: 'No questions found to update with lab guide' });
            }

        } catch (error) {
            console.error('Error:', error);

            if (error.code === 'ECONNREFUSED') {
                return res.status(500).json({ error: 'Database connection error' });
            } else {
                return res.status(500).json({ error: 'Internal server error' });
            }
        }
    });
}

module.exports = newLabGuide;
