// A function to test the validity of questions
const OpenAI = require('openai');
const fs = require('fs');
require('dotenv').config();
const path = require('path');

/**
 *
 * @param {object} app - The Express application instance.
 * @param {object} pool - The database connection pool.
 */

async function validityCheck(app, pool) {

    if (!pool) {
        console.error('Database connection pool not found');
        return;
      }

    let databaseresult;
    let checkResponse;

    try {
        const query = `
            SELECT q.question_text, q.correct_answer, q.id, q.last_validated, t.name AS topic_name
            FROM questions q
            JOIN topics t ON t.id = q.topic_id
            WHERE q.deleted_at IS NULL
              AND (q.last_validated < NOW() - INTERVAL '90 days' OR q.last_validated IS NULL)
            ORDER BY q.last_validated LIMIT 1
        `;
        const result = await pool.query(query)

        if (result.rows.length === 0) {
            return;
        } else {
            databaseresult = result.rows[0];
        }
    } catch (error) {
        console.error('Error fetching questions:', error);
        return ({ error: 'Database query error' });
    }

    // Load the prompt from a file
    const filePath = path.join(__dirname, '../prompts/QuestionValidityCheck.txt');
    const unfilledPrompt = await fs.promises.readFile(filePath, 'utf8');
    const filledPrompt = unfilledPrompt
        .replace('{{topic_name}}', databaseresult.topic_name || '')
        .replace('{{Question_text}}', databaseresult.question_text)
        .replace('{{Answer_text}}', databaseresult.correct_answer);

    //console.log(filledPrompt);
    //return;

    try {
        const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

        const response = await openai.responses.create({
            model: 'gpt-5-mini',
            input: [
                {
                    role: 'user',
                    content: [
                        {
                            type: 'input_text',
                            text: filledPrompt,
                        }
                    ]
                }
            ],
            reasoning: { effort: 'medium', summary: 'auto' },
            tools: [{
                type: 'web_search',
                user_location: { type: 'approximate', country: 'US' },
                search_context_size: 'medium',
            }],
        }, { timeout: 120000 });

        const outputItem = response.output?.find(item => item.role === 'assistant');
        const messageContent = outputItem?.content?.find(c => c.type === 'output_text')?.text?.trim();
        if (!messageContent) throw new Error('Unexpected response structure from OpenAI');

        console.log(JSON.stringify({
            type: 'ai_usage',
            timestamp: new Date().toISOString(),
            model: response.model,
            input_tokens: response.usage?.input_tokens,
            output_tokens: response.usage?.output_tokens,
        }));

        try {
            checkResponse = JSON.parse(messageContent);
        } catch (error) {
            console.error('Error parsing OpenAI response:', error);
            return;
        }

    } catch (error) {
        console.error('Error calling OpenAI:', error);
        return;
    }

    // Pass (>89): stamp last_validated. Fail (<=89): soft-delete (hide the
    // question), never destroy it and never touch user_answers — issue #61.
    if (parseFloat(checkResponse.Answer_validity) > 89) {
        try {
            const docsUrl = checkResponse.docs_url || null;
            const query = docsUrl
                ? "UPDATE questions SET last_validated = NOW(), docs_url = $2 WHERE id = $1 RETURNING *"
                : "UPDATE questions SET last_validated = NOW() WHERE id = $1 RETURNING *";
            const params = docsUrl ? [databaseresult.id, docsUrl] : [databaseresult.id];
            const result = await pool.query(query, params)
            console.log(`[validity-cron] question ${databaseresult.id} passed${docsUrl ? ' (docs_url set)' : ''}`);
            return (result.rows);
        } catch (error) {
            console.error('Error updating question:', error);
            return ({ error: 'Database query error' });
        }
    } else {
        // Soft-delete: hide the question, do NOT destroy it, and do NOT touch
        // user_answers. A failing score must not move any user's streak,
        // accuracy, or answered count (issue #61). Snapshot the original text +
        // answer into the feedback row first so a wrong AI call is fully
        // recoverable (the model's suggested Correct_answer is preserved via the
        // ...checkResponse spread as before).
        try {
            const result = await pool.query(
                "UPDATE questions SET deleted_at = NOW(), last_validated = NOW() WHERE id = $1 AND deleted_at IS NULL RETURNING *",
                [databaseresult.id]
            );
            console.log(`[validity-cron] question ${databaseresult.id} scored ${checkResponse.Answer_validity}/100 — soft-deleted`);
            await pool.query(
                `INSERT INTO feedback (user_id, type, message, metadata) VALUES (NULL, 'question_validity', $1, $2)`,
                [
                    `Validity cron soft-deleted question #${databaseresult.id} (${databaseresult.topic_name}): score ${checkResponse.Answer_validity}/100`,
                    JSON.stringify({
                        question_id: databaseresult.id,
                        topic_name: databaseresult.topic_name,
                        ...checkResponse,
                        original_question_text: databaseresult.question_text,
                        original_correct_answer: databaseresult.correct_answer,
                    }),
                ]
            );
            return (result.rows);
        } catch (error) {
            console.error('Error soft-deleting question:', error);
            return ({ error: 'Database query error' });
        }
    }

}

module.exports = validityCheck;