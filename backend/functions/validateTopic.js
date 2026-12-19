const fs = require('fs');
const path = require('path');
const OpenAI = require('openai');

let isRunning = false;

async function validateTopic(pool) {
    if (isRunning) {
        console.log('[topic-validation-cron] Skipping — previous run still in progress');
        return;
    }
    isRunning = true;

    try {
        // Pick the topic least recently validated (or never validated)
        const { rows } = await pool.query(`
            SELECT id, name, vendor, examnumber, official_url
            FROM topics
            WHERE deleted_at IS NULL
              AND (last_validated < NOW() - INTERVAL '7 days'
               OR last_validated IS NULL)
            ORDER BY last_validated ASC NULLS FIRST
            LIMIT 1
        `);

        if (rows.length === 0) {
            console.log('[topic-validation-cron] All topics validated within the last 7 days');
            return;
        }

        const topic = rows[0];
        const { id, name, vendor, examnumber, official_url } = topic;
        console.log(`[topic-validation-cron] Checking topic "${name}" (id ${id})`);

        // ── AI currency + URL check ──────────────────────────────────────────
        const promptPath = path.join(__dirname, '../prompts/TopicValidityCheck.txt');
        const rawPrompt = await fs.promises.readFile(promptPath, 'utf8');
        const prompt = rawPrompt
            .replace('{{topic_name}}', name || '')
            .replace('{{vendor}}', vendor || '')
            .replace('{{examnumber}}', examnumber || '')
            .replace('{{official_url}}', official_url || '');

        const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
        const response = await openai.responses.create({
            model: 'gpt-5-mini',
            input: [{ role: 'user', content: [{ type: 'input_text', text: prompt }] }],
            reasoning: { effort: 'medium', summary: 'auto' },
            tools: [{
                type: 'web_search',
                user_location: { type: 'approximate', country: 'US' },
                search_context_size: 'medium',
            }],
        }, { timeout: 120000 });

        const outputItem = response.output?.find(item => item.role === 'assistant');
        const raw = outputItem?.content?.find(c => c.type === 'output_text')?.text?.trim();
        if (!raw) throw new Error('Unexpected response structure from OpenAI');

        let aiResult;
        try {
            aiResult = JSON.parse(raw);
        } catch (_) {
            console.error('[topic-validation-cron] Could not parse AI response:', raw);
            aiResult = null;
        }

        if (aiResult) {
            if (aiResult.is_current === false) {
                await insertAlertIfNeeded(pool, id, name,
                    `AI flagged topic "${name}" as potentially outdated: ${aiResult.reason}`,
                    { topic_id: id, check: 'ai_currency', reason: aiResult.reason }
                );
            } else {
                console.log(`[topic-validation-cron] AI says "${name}" is current: ${aiResult.reason}`);
            }

            // Update official_url if AI found a better or corrected one
            const suggestedUrl = aiResult.official_url?.trim() || null;
            if (suggestedUrl && suggestedUrl !== official_url) {
                await pool.query('UPDATE topics SET official_url = $1 WHERE id = $2', [suggestedUrl, id]);
                console.log(`[topic-validation-cron] Updated official_url for "${name}": ${suggestedUrl}`);
            }
        }

        // ── Always stamp last_validated ───────────────────────────────────────
        await pool.query(
            'UPDATE topics SET last_validated = NOW() WHERE id = $1',
            [id]
        );
        console.log(`[topic-validation-cron] Finished checking "${name}"`);

    } finally {
        isRunning = false;
    }
}

/**
 * Inserts a feedback alert only if no pending alert already exists for this topic_id + check type.
 */
async function insertAlertIfNeeded(pool, topicId, topicName, message, metadata) {
    const existing = await pool.query(`
        SELECT 1 FROM feedback
        WHERE type = 'topic_validation'
          AND status = 'pending'
          AND metadata->>'topic_id' = $1
        LIMIT 1
    `, [String(topicId)]);

    if (existing.rows.length > 0) {
        console.log(`[topic-validation-cron] Pending alert already exists for topic "${topicName}" — skipping insert`);
        return;
    }

    await pool.query(
        `INSERT INTO feedback (user_id, type, message, metadata)
         VALUES (NULL, 'topic_validation', $1, $2)`,
        [message, JSON.stringify(metadata)]
    );
    console.log(`[topic-validation-cron] Alert created: ${message}`);
}

module.exports = validateTopic;
