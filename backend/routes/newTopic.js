// Purpose: To generate a new topic for the user to explore
const OpenAI = require('openai');
const fs = require('fs');
const path = require('path');
const resolveUser = require('../middleware/resolveUser');
const getEmbeddings = require('../functions/getEmbeddingsFromOpenAI');
const cosineSimilarity = require('../functions/similarity');
const { markPaidCallStarted } = require('../middleware/paidCall');

// The live topic whose name is exactly $1, in the shape the 409 exact_match answer carries.
const EXACT_TOPIC_SQL = `
    SELECT t.id, t.name, g.name AS group_name, g.id AS group_id,
           d.name AS domain_name, d.id AS domain_id
    FROM topics t
    JOIN groups g ON g.id = t.group_id
    JOIN domains d ON d.id = g.domain_id
    WHERE t.name = $1 AND t.deleted_at IS NULL
`;

// topics.group_id is a PostgreSQL integer.
const MAX_PG_INTEGER = 2147483647;

/**
 * Sets up the /api/topics/chatgpt route.
 *
 * @param {object} app - The Express application instance.
 * @param {object} pool - The database connection pool.
 */

function newTopic(app, pool) {

    const promptText = fs.readFileSync(path.join(__dirname, '..', 'prompts', 'NewTopicPrompt.txt'), 'utf8');

    app.post('/api/topics/chatgpt', async (req, res) => {
        const { topicName, groupId: rawGroupId, groupName, domainName } = req.body;

        if (!topicName || typeof topicName !== 'string' || topicName.trim().length === 0) {
            return res.status(400).json({ error: 'topicName is required.' });
        }
        // Both names are optional, but when present they are length-checked and
        // interpolated into the prompt as strings, so check the type with typeof.
        if ((groupName != null && typeof groupName !== 'string') || (domainName != null && typeof domainName !== 'string')) {
            return res.status(400).json({ error: 'groupName and domainName must be strings.' });
        }
        if (topicName.length > 200 || (groupName && groupName.length > 200) || (domainName && domainName.length > 200)) {
            return res.status(400).json({ error: 'Input too long.' });
        }
        // Accept a positive integer sent as a number or a numeric string, and use the
        // parsed number from here on. Rejecting anything else before the queries
        // below gives the caller a 400 instead of a database error.
        const groupId = (typeof rawGroupId === 'number' || typeof rawGroupId === 'string') ? Number(rawGroupId) : NaN;
        if (!Number.isInteger(groupId) || groupId < 1 || groupId > MAX_PG_INTEGER) {
            return res.status(400).json({ error: 'groupId must be a positive integer.' });
        }

        // A typed name that already exists is answered from the database, before any
        // paid call. The model's normalised name is checked again after the call.
        try {
            const existing = await pool.query(EXACT_TOPIC_SQL, [topicName.trim()]);
            if (existing.rows.length > 0) {
                return res.status(409).json({ warning: 'exact_match', topic: existing.rows[0] });
            }
        } catch (error) {
            console.error('Error fetching topics from database:', error);
            return res.status(500).json({ error: 'Database query error' });
        }

        let groupTopics;
        let allDomainsGroups;
        try {
            // Get the current topics from the database
            groupTopics = await pool.query('SELECT * FROM topics WHERE group_id = $1 AND deleted_at IS NULL', [groupId]);

            // Fetch all domains and groups for placement context
            allDomainsGroups = await pool.query(`
                SELECT d.id AS domain_id, d.name AS domain_name, g.id AS group_id, g.name AS group_name
                FROM domains d
                JOIN groups g ON g.domain_id = d.id
                ORDER BY d.name, g.name
            `);
        } catch (error) {
            console.error('Error reading topics and groups from database:', error);
            return res.status(500).json({ error: 'Database query error' });
        }

        // join the topics into a string split by commas
        groupTopics = groupTopics.rows.map(topic => topic.name).join(', ');

        const domainGroupMap = {};
        for (const row of allDomainsGroups.rows) {
            if (!domainGroupMap[row.domain_name]) domainGroupMap[row.domain_name] = [];
            domainGroupMap[row.domain_name].push({ id: row.group_id, name: row.group_name });
        }
        const domainsAndGroups = Object.entries(domainGroupMap)
            .map(([d, gs]) => `${d}: ${gs.map(g => g.name).join(', ')}`)
            .join('\n');

        const filledPrompt = promptText
            .replace('{{topic}}', topicName)
            .replace('{{domain}}', domainName || '')
            .replace('{{group}}', groupName)
            .replace('{{groupTopics}}', groupTopics)
            .replace('{{domainsAndGroups}}', domainsAndGroups);

        async function callOpenAI() {
            try {
                const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

                markPaidCallStarted(res);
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
                }, { timeout: 30000 });

                console.log(JSON.stringify({
                    type: 'ai_usage',
                    timestamp: new Date().toISOString(),
                    model: response.model,
                    input_tokens: response.usage?.input_tokens,
                    output_tokens: response.usage?.output_tokens,
                }));

                // Extract text from the Responses API output
                const outputItem = response.output?.find(item => item.role === 'assistant');
                const rawText = outputItem?.content?.find(c => c.type === 'output_text')?.text?.trim();
                if (!rawText) throw new Error('Unexpected response structure from OpenAI');

                // Parse the response from OpenAI
                const parsedResponse = JSON.parse(rawText);

                // Check if a Name was returned
                if (!parsedResponse.officialName) {
                    return res.json({ error: 'No topic name was returned' });
                }

                // Check if the database already contains this topic
                try {
                    const result = await pool.query(EXACT_TOPIC_SQL, [parsedResponse.officialName]);

                    if (result.rows.length > 0) {
                        return res.status(409).json({ warning: 'exact_match', topic: result.rows[0] });
                    }
                } catch (error) {
                    console.error('Error fetching topics from database:', error);
                    return res.status(500).json({ error: 'Database query error' });
                }

                // Similarity check (skip if force: true in request body)
                if (!req.body.force) {
                    let queryEmbedding = null;
                    try {
                        queryEmbedding = await getEmbeddings(parsedResponse.officialName);
                    } catch (_) { /* skip silently — don't block creation if embedding fails */ }

                    if (queryEmbedding) {
                        const { rows: allTopics } = await pool.query(`
                            SELECT t.id, t.name, t.embedding, g.name AS group_name, g.id AS group_id,
                                   d.name AS domain_name, d.id AS domain_id
                            FROM topics t
                            JOIN groups g ON g.id = t.group_id
                            JOIN domains d ON d.id = g.domain_id
                            WHERE t.deleted_at IS NULL AND t.embedding IS NOT NULL
                        `);

                        const similar = allTopics
                            .map(t => ({ ...t, similarity: cosineSimilarity(queryEmbedding, t.embedding) }))
                            .filter(t => t.similarity >= 0.85)
                            .sort((a, b) => b.similarity - a.similarity)
                            .slice(0, 5)
                            .map(({ embedding, ...rest }) => rest);

                        if (similar.length > 0) {
                            return res.status(409).json({
                                warning: 'similar_topics',
                                topics: similar,
                            });
                        }
                    }
                }

                // Wrong group check (skip if force: true)
                if (!req.body.force && parsedResponse.belongsInThisGroup === false && parsedResponse.suggestedDomain && parsedResponse.suggestedGroup) {
                    const suggestedDomainRow = allDomainsGroups.rows.find(r => r.domain_name === parsedResponse.suggestedDomain);
                    const suggestedGroupRow = allDomainsGroups.rows.find(r => r.domain_name === parsedResponse.suggestedDomain && r.group_name === parsedResponse.suggestedGroup);
                    return res.status(409).json({
                        warning: 'wrong_group',
                        suggestedDomainId: suggestedGroupRow?.domain_id ?? suggestedDomainRow?.domain_id ?? null,
                        suggestedDomainName: parsedResponse.suggestedDomain,
                        suggestedGroupId: suggestedGroupRow?.group_id ?? null,
                        suggestedGroupName: parsedResponse.suggestedGroup,
                    });
                }

                // Generate embedding for the topic name
                let topicEmbedding = null;
                try {
                    topicEmbedding = await getEmbeddings(parsedResponse.officialName);
                } catch (_) { /* non-fatal — topic creates without embedding */ }

                // Add the topic to the database
                try {
                    const result = await pool.query(
                        'INSERT INTO topics (name, group_id, vendor, expected_exam_questions, examnumber, official_url, lab_guide_viable, embedding) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *',
                        [parsedResponse.officialName, groupId, parsedResponse.vendor || '', parsedResponse.upperLimitQuestions ?? 50, parsedResponse.examNumber, parsedResponse.officialUrl || null, parsedResponse.labGuideViable ?? true, topicEmbedding]
                    );

                    // Fire-and-forget: log new topic creation for admin review
                    resolveUser(req, pool).then(userId => {
                        pool.query(
                            `INSERT INTO feedback (user_id, type, message, metadata) VALUES ($1, 'new_topic', $2, $3)`,
                            [userId, parsedResponse.officialName, JSON.stringify({ topic_id: result.rows[0].id, group_id: groupId, group_name: groupName, domain_name: domainName })]
                        ).catch(err => console.error('[newTopic] feedback insert failed:', err));
                    }).catch(() => {});

                    return res.json({ newTopic: result.rows[0] });
                } catch (error) {
                    console.error('Error adding topic to database:', error);
                    res.status(500).json({ error: 'Database query error' });
                }

            } catch (error) {
                console.error('Error fetching topic:', error);
                res.status(500).json({ error: 'OpenAI API error' });
            }
        }

        // Call the OpenAI API
        await callOpenAI();
    });
}

module.exports = newTopic;