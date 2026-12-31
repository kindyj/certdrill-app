const fs = require('fs');
const path = require('path');
const { askClaude } = require('./claude');
const { fillTemplate } = require('./fillTemplate');
const { httpUrl } = require('./httpUrl');

const DEADLINE_MS = 120 * 1000;

const SCHEMA = {
    type: 'object',
    properties: {
        is_current: { type: 'boolean' },
        reason: { type: 'string' },
        official_url: { type: 'string' },
    },
    required: ['is_current', 'reason', 'official_url'],
    additionalProperties: false,
};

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
        const aiResult = await askClaude({
            caller: 'topicCheck',
            prompt: fillTemplate(rawPrompt, { topic_name: name, vendor, examnumber, official_url }),
            schema: SCHEMA,
            deadlineMs: DEADLINE_MS,
        });

        if (aiResult.is_current) {
            console.log(`[topic-validation-cron] AI says "${name}" is current: ${aiResult.reason}`);
        } else {
            await insertAlertIfNeeded(pool, id, name,
                `AI flagged topic "${name}" as potentially outdated: ${aiResult.reason}`,
                { topic_id: id, check: 'ai_currency', reason: aiResult.reason }
            );
        }

        // Update official_url if AI found a better or corrected one
        const suggestedUrl = httpUrl(aiResult.official_url);
        if (suggestedUrl && suggestedUrl !== official_url) {
            await pool.query('UPDATE topics SET official_url = $1 WHERE id = $2', [suggestedUrl, id]);
            console.log(`[topic-validation-cron] Updated official_url for "${name}": ${suggestedUrl}`);
        }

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
