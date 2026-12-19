const OpenAI = require('openai');
const fs = require('fs');
const path = require('path');
const { markPaidCallStarted } = require('../middleware/paidCall');

/**
 * 
 * @param {object} app - The Express application instance.
 * @param {object} pool - The database connection pool.
 */

// Function
function newLabGuide(app, pool) {
    app.post('/api/labguides/chatgpt', async (req, res) => {
        const { topicAnswer, topicId } = req.body;

        if (!topicAnswer || typeof topicAnswer !== 'string' || topicAnswer.trim().length === 0) {
            return res.status(400).json({ error: 'topicAnswer is required.' });
        }
        if (topicAnswer.length > 1000) {
            return res.status(400).json({ error: 'Input too long.' });
        }

        try {
            // Fetch question context from the database
            const result = await pool.query(
                // The question is looked up among those the topic serves (its own and
                // ones shared through a subtopic) or generated: Study sends the topic
                // being studied, and Study Everything sends the question's own topic.
                `SELECT
                  q.id,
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
                WHERE  q.correct_answer = $2
                  AND  q.deleted_at IS NULL
                  AND  (q.topic_id = $1 OR EXISTS (
                         SELECT 1 FROM topic_questions tq
                         WHERE tq.topic_id = $1 AND tq.question_id = q.id))
                ORDER BY (q.topic_id = $1) DESC, q.id
                LIMIT  1`,
                [topicId, topicAnswer]
            );

            if (result.rows.length === 0) {
                return res.status(404).json({ error: 'Topic not found' });
            }

            const row = result.rows[0];

            if (row.lab_guide) {
                return res.json({ message: 'Lab guide already exists', data: row.lab_guide });
            }

            // Import the text file containing the prompt
            const prompt = fs.readFileSync(path.join(__dirname, '..', 'prompts', 'newGuidePrompt.txt'), 'utf8');

            // Replace placeholders in the prompt with the actual values
            const filledPrompt = prompt
                .replace(/\{\{domainName\}\}/g,    row.domain_name)
                .replace(/\{\{topicName\}\}/g,     row.topic_name)
                .replace(/\{\{questionText\}\}/g,  row.question_text)
                .replace(/\{\{correctAnswer\}\}/g, topicAnswer)
                .replace(/\{\{explanation\}\}/g,   row.explanation || '');

            // Call OpenAI API
            const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

            markPaidCallStarted(res);
            const openAIResponse = await openai.responses.create({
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
                tools: [{ type: 'web_search', user_location: { type: 'approximate', country: 'US' }, search_context_size: 'medium' }],
            }, { timeout: 120000 });

            const outputItem = openAIResponse.output?.find(item => item.role === 'assistant');
            const messageContent = outputItem?.content?.find(c => c.type === 'output_text')?.text?.trim();
            if (!messageContent) throw new Error('Unexpected response structure from OpenAI');

            console.log(JSON.stringify({
                type: 'ai_usage',
                timestamp: new Date().toISOString(),
                model: openAIResponse.model,
                input_tokens: openAIResponse.usage?.input_tokens,
                output_tokens: openAIResponse.usage?.output_tokens,
            }));


            // Update the database table questions with the new lab guide
            const updateResult = await pool.query(
                'UPDATE questions SET lab_guide = $1 WHERE id = $2 RETURNING *',
                [messageContent, result.rows[0].id]
            );

            if (updateResult.rows.length > 0) {
                return res.json({ message: 'Lab guide added successfully', data: messageContent });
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
