const express = require('express');
const { listenForClientErrors } = require('../functions/clientErrorListener');
const adminOnly = require('../middleware/adminOnly');
const getEmbeddings = require('../functions/getEmbeddingsFromOpenAI');
const { markPaidCallStarted } = require('../middleware/paidCall');
const cosineSimilarity = require('../functions/similarity');
const { ALLOWED_TOPIC_FIELDS, validateTopicFields, normalizeTopicField } = require('../functions/validateTopicFields');

const ALLOWED_FIELDS = ALLOWED_TOPIC_FIELDS;

module.exports = (pool, aiLimiter) => {
    const router = express.Router();
    const adminOnlyMw = adminOnly(pool);

    // POST /api/admin/topics/backfill-embeddings
    router.post('/backfill-embeddings', adminOnlyMw, async (req, res) => {
        res.status(202).json({ message: 'Backfill started — check server logs for progress.' });
        // fire and forget below
        (async () => {
            const { rows } = await pool.query(`SELECT id, name FROM topics WHERE embedding IS NULL AND deleted_at IS NULL`);
            const total = rows.length;
            let updated = 0;
            for (const topic of rows) {
                try {
                    const embedding = await getEmbeddings(topic.name);
                    await pool.query('UPDATE topics SET embedding = $1 WHERE id = $2', [embedding, topic.id]);
                    updated++;
                    console.log(`[backfill] Done ${updated}/${total}: "${topic.name}"`);
                } catch (err) {
                    console.error(`[backfill] Error for "${topic.name}": ${err.message}`);
                }
            }
            console.log(`[backfill] Complete — ${updated} topics updated`);
        })().catch(err => console.error('[backfill] Fatal error:', err.message));
    });

    // GET /api/admin/topics/similar
    router.get('/similar', adminOnlyMw, aiLimiter, async (req, res) => {
        const { name } = req.query;
        if (!name) return res.status(400).json({ error: 'name query param required' });
        try {
            markPaidCallStarted(res);
            const queryEmbedding = await getEmbeddings(name);
            const { rows } = await pool.query(`
                SELECT t.id, t.name, t.embedding, g.name AS group_name, d.name AS domain_name
                FROM topics t
                JOIN groups g ON g.id = t.group_id
                JOIN domains d ON d.id = g.domain_id
                WHERE t.deleted_at IS NULL AND t.embedding IS NOT NULL
            `);
            const results = rows
                .map(t => ({ ...t, similarity: cosineSimilarity(queryEmbedding, t.embedding) }))
                .filter(t => t.similarity >= 0.85)
                .sort((a, b) => b.similarity - a.similarity)
                .slice(0, 5)
                .map(({ embedding, ...rest }) => rest);
            res.json(results);
        } catch (err) {
            if (err.status === 429) return res.status(429).json({ error: 'OpenAI rate limit. Try again shortly.' });
            console.error('[similar] Error:', err.message);
            res.status(500).json({ error: 'Failed to compute similarity.' });
        }
    });

    // GET /api/admin/topics/duplicates
    router.get('/duplicates', adminOnlyMw, async (req, res) => {
        try {
            const { rows } = await pool.query(`
                SELECT t.id, t.name, t.embedding, g.name AS group_name, d.name AS domain_name
                FROM topics t
                JOIN groups g ON g.id = t.group_id
                JOIN domains d ON d.id = g.domain_id
                WHERE t.deleted_at IS NULL AND t.embedding IS NOT NULL
            `);
            const pairs = [];
            for (let i = 0; i < rows.length; i++) {
                for (let j = i + 1; j < rows.length; j++) {
                    const sim = cosineSimilarity(rows[i].embedding, rows[j].embedding);
                    if (sim >= 0.85) {
                        pairs.push({
                            topicA: { id: rows[i].id, name: rows[i].name, group_name: rows[i].group_name, domain_name: rows[i].domain_name },
                            topicB: { id: rows[j].id, name: rows[j].name, group_name: rows[j].group_name, domain_name: rows[j].domain_name },
                            similarity: sim,
                        });
                    }
                }
            }
            pairs.sort((a, b) => b.similarity - a.similarity);
            res.json(pairs.slice(0, 20));
        } catch (err) {
            console.error('[duplicates] Error:', err.message);
            res.status(500).json({ error: 'Failed to find duplicates.' });
        }
    });

    // GET /api/admin/topics/merge/preview
    router.get('/merge/preview', adminOnlyMw, async (req, res) => {
        const sourceId = parseInt(req.query.sourceId, 10);
        const targetId = parseInt(req.query.targetId, 10);
        if (!sourceId || !targetId) return res.status(400).json({ error: 'sourceId and targetId required' });
        if (sourceId === targetId) return res.status(400).json({ error: 'sourceId and targetId must differ' });
        try {
            const topicQuery = `
                SELECT t.*, g.name AS group_name, d.name AS domain_name
                FROM topics t
                JOIN groups g ON g.id = t.group_id
                JOIN domains d ON d.id = g.domain_id
                WHERE t.id = $1 AND t.deleted_at IS NULL
            `;
            const [srcResult, tgtResult] = await Promise.all([
                pool.query(topicQuery, [sourceId]),
                pool.query(topicQuery, [targetId]),
            ]);
            if (!srcResult.rows[0]) return res.status(404).json({ error: 'Source topic not found' });
            if (!tgtResult.rows[0]) return res.status(404).json({ error: 'Target topic not found' });

            const [qCount, gCount] = await Promise.all([
                pool.query('SELECT COUNT(*) FROM questions WHERE topic_id = $1 AND deleted_at IS NULL', [sourceId]),
                pool.query('SELECT COUNT(*) FROM goals WHERE topic = $1', [sourceId]),
            ]);

            const source = { ...srcResult.rows[0], question_count: parseInt(qCount.rows[0].count, 10), goal_count: parseInt(gCount.rows[0].count, 10) };
            res.json({ source, target: tgtResult.rows[0] });
        } catch (err) {
            console.error('[merge-preview] Error:', err.message);
            res.status(500).json({ error: 'Preview failed.' });
        }
    });

    // POST /api/admin/topics/merge
    router.post('/merge', adminOnlyMw, async (req, res) => {
        const { sourceId, targetId, resolvedFields } = req.body;
        if (!sourceId || !targetId || !resolvedFields) return res.status(400).json({ error: 'sourceId, targetId, resolvedFields required' });
        if (sourceId === targetId) return res.status(400).json({ error: 'sourceId and targetId must differ' });

        // Whitelist the field *names*...
        const unknownFields = Object.keys(resolvedFields).filter(k => !ALLOWED_FIELDS.includes(k));
        if (unknownFields.length > 0) return res.status(400).json({ error: `Unknown fields: ${unknownFields.join(', ')}` });

        // ...and their *values*, under the same rules the admin PATCH handler enforces.
        const validationError = validateTopicFields(resolvedFields);
        if (validationError) return res.status(400).json({ error: validationError });

        let client;
        let detachErrorListener = () => {};
        try {
            client = await pool.connect();
        } catch (err) {
            console.error('[merge] Error acquiring a database client:', err.message);
            return res.status(500).json({ error: 'Merge failed.' });
        }
        try {
            detachErrorListener = listenForClientErrors(client, 'merge');
            // Pre-transaction validations
            const [srcResult, tgtResult] = await Promise.all([
                client.query('SELECT id FROM topics WHERE id = $1 AND deleted_at IS NULL', [sourceId]),
                client.query('SELECT id FROM topics WHERE id = $1 AND deleted_at IS NULL', [targetId]),
            ]);
            if (!srcResult.rows[0]) return res.status(404).json({ error: 'Source topic not found' });
            if (!tgtResult.rows[0]) return res.status(404).json({ error: 'Target topic not found' });

            // Collision-check and embed the *normalized* name — it's what actually
            // gets stored, so checking the raw value would let " AWS " past a
            // collision with "AWS" and then store the colliding trimmed form.
            const mergedName = resolvedFields.name !== undefined
                ? normalizeTopicField('name', resolvedFields.name)
                : undefined;

            // Name collision check
            if (mergedName) {
                const collision = await client.query(
                    'SELECT id FROM topics WHERE name = $1 AND id NOT IN ($2, $3) AND deleted_at IS NULL',
                    [mergedName, sourceId, targetId]
                );
                if (collision.rows.length > 0) return res.status(409).json({ error: `Topic name "${mergedName}" already exists` });
            }

            // Compute embedding before transaction
            let newEmbedding = null;
            if (mergedName) {
                try {
                    newEmbedding = await getEmbeddings(mergedName);
                } catch (err) {
                    console.warn('[merge] Embedding generation failed:', err.message);
                    // non-fatal — proceed without updating embedding
                }
            }

            // Build SET clause for target update
            const setClauses = [];
            const values = [];
            ALLOWED_FIELDS.forEach(field => {
                if (field in resolvedFields) {
                    values.push(normalizeTopicField(field, resolvedFields[field]));
                    setClauses.push(`${field} = $${values.length}`);
                }
            });
            if (newEmbedding !== null) {
                values.push(newEmbedding);
                setClauses.push(`embedding = $${values.length}`);
            }
            if (setClauses.length === 0 && newEmbedding === null) {
                return res.status(400).json({ error: 'No fields to update' });
            }
            values.push(targetId);
            const targetParamIdx = values.length;

            await client.query('BEGIN');

            // 1. Remap questions
            await client.query('UPDATE questions SET topic_id = $1 WHERE topic_id = $2', [targetId, sourceId]);

            // 1b. Remap subtopic links (two-step for the primary key): the target
            //     keeps its own link where both topics had one.
            await client.query(
                'UPDATE topic_subtopics SET topic_id = $1 WHERE topic_id = $2 AND subtopic_id NOT IN (SELECT subtopic_id FROM topic_subtopics WHERE topic_id = $1)',
                [targetId, sourceId]
            );
            await client.query('DELETE FROM topic_subtopics WHERE topic_id = $1', [sourceId]);

            // 2. Remap goals (two-step for UNIQUE constraint)
            await client.query(
                'UPDATE goals SET topic = $1 WHERE topic = $2 AND user_id NOT IN (SELECT user_id FROM goals WHERE topic = $1)',
                [targetId, sourceId]
            );
            await client.query('DELETE FROM goals WHERE topic = $1', [sourceId]);

            // 3. Soft-delete source FIRST — must happen before updating target name,
            //    because the partial unique index on topics(name) WHERE deleted_at IS NULL
            //    would fire if both rows are still "active" when the name is changed.
            await client.query('UPDATE topics SET deleted_at = NOW() WHERE id = $1', [sourceId]);

            // 4. Update target fields (source is now soft-deleted, name conflict resolved)
            await client.query(
                // SECURITY NOTE: $${targetParamIdx} is the final parameter index after all SET clauses — correctly targets the row by id.
                `UPDATE topics SET ${setClauses.join(', ')} WHERE id = $${targetParamIdx}`,
                values
            );

            await client.query('COMMIT');

            // Return updated target
            const updated = await client.query(
                `SELECT t.*, g.name AS group_name, d.name AS domain_name FROM topics t JOIN groups g ON g.id = t.group_id JOIN domains d ON d.id = g.domain_id WHERE t.id = $1`,
                [targetId]
            );
            res.json(updated.rows[0]);
        } catch (err) {
            await client.query('ROLLBACK').catch(() => {});
            console.error('[merge] Error:', err.message);
            res.status(500).json({ error: 'Merge failed.' });
        } finally {
            detachErrorListener();
            client.release();
        }
    });

    return router;
};
