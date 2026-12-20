const OpenAI = require('openai');
const fs = require('fs');
const path = require('path');
const express = require('express');
const adminOnly = require('../middleware/adminOnly');
const { TOPIC_DEFICIT_SQL, TOPIC_LIVE_QUESTIONS_JOIN_SQL, TOPIC_LIVE_QUESTION_COUNT_SQL } = require('../functions/topicTarget');

module.exports = (pool) => {
    const router = express.Router();

    router.post('/admin/check-validity/:questionId', adminOnly(pool), async (req, res) => {
        const { questionId } = req.params;

        try {
            // 1. Fetch question + topic_name
            const { rows } = await pool.query(`
                SELECT q.id, q.question_text, q.correct_answer, t.name AS topic_name
                FROM questions q JOIN topics t ON t.id = q.topic_id
                WHERE q.id = $1
            `, [questionId]);
            if (!rows.length) return res.status(404).json({ error: 'Question not found' });
            const q = rows[0];

            // 2. Load + fill prompt (reuse QuestionValidityCheck.txt)
            const raw = await fs.promises.readFile(
                path.join(__dirname, '../prompts/QuestionValidityCheck.txt'), 'utf8'
            );
            const prompt = raw
                .replace('{{topic_name}}', q.topic_name || '')
                .replace('{{Question_text}}', q.question_text)
                .replace('{{Answer_text}}', q.correct_answer);

            // 3. Call OpenAI (web_search + reasoning, same config as cron)
            const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
            const response = await openai.responses.create({
                model: 'gpt-5-mini',
                input: [{ role: 'user', content: [{ type: 'input_text', text: prompt }] }],
                reasoning: { effort: 'medium', summary: 'auto' },
                tools: [{ type: 'web_search', user_location: { type: 'approximate', country: 'US' }, search_context_size: 'medium' }],
            }, { timeout: 150000 });

            const outputItem = response.output?.find(i => i.role === 'assistant');
            const text = outputItem?.content?.find(c => c.type === 'output_text')?.text?.trim();
            const result = JSON.parse(text);

            // 4a. Pass
            if (parseFloat(result.Answer_validity) > 89) {
                await pool.query(
                    'UPDATE questions SET last_validated = NOW(), last_validity_note = $2 WHERE id = $1',
                    [q.id, result.Explanation || null]
                );
                return res.json({ ...result, deleted: false });
            }

            // 4b. Fail — soft-delete (hide the question), never destroy it and
            // never touch user_answers, mirroring functions/validityCheck.js.
            // Snapshot the original text + answer so the call is recoverable
            // (issue #61). `deleted: true` is kept for the frontend — the
            // question does disappear from view, just recoverably now.
            await pool.query(
                'UPDATE questions SET deleted_at = NOW(), last_validated = NOW() WHERE id = $1 AND deleted_at IS NULL',
                [q.id]
            );
            await pool.query(
                `INSERT INTO feedback (user_id, type, message, metadata) VALUES (NULL, 'question_validity', $1, $2)`,
                [
                    `Admin validity check soft-deleted question #${q.id} (${q.topic_name}): score ${result.Answer_validity}/100`,
                    JSON.stringify({
                        question_id: q.id,
                        topic_name: q.topic_name,
                        ...result,
                        original_question_text: q.question_text,
                        original_correct_answer: q.correct_answer,
                    }),
                ]
            );
            return res.json({ ...result, deleted: true });

        } catch (err) {
            console.error('[adminQuestions] check-validity error:', err);
            return res.status(500).json({ error: 'Validity check failed.' });
        }
    });

    router.patch('/admin/questions/:questionId/answer', adminOnly(pool), async (req, res) => {
        const { questionId } = req.params;
        const { correct_answer } = req.body;

        if (!correct_answer || typeof correct_answer !== 'string' || !correct_answer.trim()) {
            return res.status(400).json({ error: 'correct_answer is required.' });
        }

        try {
            const { rows } = await pool.query(
                'UPDATE questions SET correct_answer = $1 WHERE id = $2 RETURNING id, correct_answer',
                [correct_answer.trim(), questionId]
            );
            if (!rows.length) return res.status(404).json({ error: 'Question not found' });
            return res.json({ ok: true, correct_answer: rows[0].correct_answer });
        } catch (err) {
            console.error('[adminQuestions] update-answer error:', err);
            return res.status(500).json({ error: 'Failed to update answer.' });
        }
    });

    // GET /api/admin/questions/deficit — per-topic deficit summary
    router.get('/admin/questions/deficit', adminOnly(pool), async (req, res) => {
        try {
            // Must use the same target as the generation crons (./functions/topicTarget),
            // or this report disagrees with what the crons actually do. It used to filter
            // `expected_exam_questions > 0`, which hid 0-topics the crons were still
            // filling — see issue #71.
            const { rows } = await pool.query(`
                SELECT
                  d.name AS domain_name,
                  g.name AS group_name,
                  t.name AS topic_name,
                  t.expected_exam_questions,
                  ${TOPIC_LIVE_QUESTION_COUNT_SQL} AS current_questions,
                  ${TOPIC_DEFICIT_SQL} AS deficit
                FROM topics t
                JOIN groups g ON g.id = t.group_id
                JOIN domains d ON d.id = g.domain_id
                ${TOPIC_LIVE_QUESTIONS_JOIN_SQL}
                WHERE t.deleted_at IS NULL
                GROUP BY t.id, t.name, t.expected_exam_questions, g.name, d.name
                HAVING ${TOPIC_DEFICIT_SQL} > 0
                ORDER BY deficit DESC
            `);
            const totalDeficit = rows.reduce((sum, r) => sum + r.deficit, 0);
            res.json({ rows, totalDeficit });
        } catch (err) {
            console.error('[adminQuestions] deficit error:', err.message);
            res.status(500).json({ error: 'Failed to fetch deficit.' });
        }
    });

    // GET /api/admin/questions — paginated, searchable, sortable list
    router.get('/admin/questions', adminOnly(pool), async (req, res) => {
        const page  = Math.max(1, parseInt(req.query.page,  10) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 25));
        // Accept `search` only as a single string; duplicate query keys
        // (?search=a&search=b) parse to an array. See #68.
        const search = typeof req.query.search === 'string' ? req.query.search.trim() || null : null;
        const offset = (page - 1) * limit;

        // SECURITY NOTE: The ORDER BY clause below uses template literal interpolation but is NOT
        // vulnerable to SQL injection. `sortCol` is always a hardcoded SQL fragment looked up from
        // the SORT_COLS whitelist object — req.query.sort is only used as a key, never interpolated
        // directly. `sortDir` can only ever be the literal strings 'DESC' or 'ASC' (ternary, no user
        // input passes through). This route is also protected by adminOnly middleware.
        const SORT_COLS = {
            id:             'q.id',
            domain_name:    'd.name',
            topic_name:     't.name',
            question_text:  'q.question_text',
            difficulty:     'q.difficulty',
            importance:     'q.importance',
            last_validated: 'q.last_validated',
        };
        const sortCol = SORT_COLS[req.query.sort] || 'd.name, t.name, q.id';
        const sortDir = req.query.dir === 'desc' ? 'DESC' : 'ASC';
        // For compound default sort don't append direction suffix
        const orderBy = SORT_COLS[req.query.sort]
            ? `${sortCol} ${sortDir} NULLS LAST`
            : sortCol;

        const missingOnly = req.query.missing === 'true';
        const missingClause = missingOnly
            ? `AND (q.youtube_link IS NULL OR q.youtube_link = ''
                 OR q.docs_url     IS NULL OR q.docs_url     = ''
                 OR q.importance   IS NULL
                 OR q.difficulty   IS NULL)`
            : '';

        try {
            const [dataResult, countResult] = await Promise.all([
                pool.query(`
                    SELECT q.id, q.question_text, q.importance, q.difficulty,
                           q.docs_url, q.youtube_link, q.youtube_keywords, q.correct_answer, q.last_validated,
                           t.name AS topic_name, g.name AS group_name, d.name AS domain_name
                    FROM questions q
                    JOIN topics t ON t.id = q.topic_id
                    JOIN groups g ON g.id = t.group_id
                    JOIN domains d ON d.id = g.domain_id
                    WHERE q.deleted_at IS NULL
                      AND ($1::text IS NULL
                        OR q.question_text ILIKE '%' || $1 || '%'
                        OR t.name ILIKE '%' || $1 || '%'
                        OR d.name ILIKE '%' || $1 || '%')
                    ${missingClause}
                    ORDER BY ${orderBy}
                    LIMIT $2 OFFSET $3
                `, [search, limit, offset]),
                pool.query(`
                    SELECT COUNT(*) AS total
                    FROM questions q
                    JOIN topics t ON t.id = q.topic_id
                    JOIN groups g ON g.id = t.group_id
                    JOIN domains d ON d.id = g.domain_id
                    WHERE q.deleted_at IS NULL
                      AND ($1::text IS NULL
                        OR q.question_text ILIKE '%' || $1 || '%'
                        OR t.name ILIKE '%' || $1 || '%'
                        OR d.name ILIKE '%' || $1 || '%')
                    ${missingClause}
                `, [search]),
            ]);

            res.json({
                questions: dataResult.rows,
                total: parseInt(countResult.rows[0].total, 10),
                page,
                limit,
            });
        } catch (err) {
            console.error('[adminQuestions] GET list error:', err.message);
            res.status(500).json({ error: 'Failed to fetch questions.' });
        }
    });

    // PATCH /api/admin/questions/:id — update metadata fields
    router.patch('/admin/questions/:id', adminOnly(pool), async (req, res) => {
        const questionId = parseInt(req.params.id, 10);
        if (isNaN(questionId)) return res.status(400).json({ error: 'Invalid question id.' });

        const { docs_url, importance, difficulty, youtube_link, youtube_keywords, correct_answer } = req.body;

        if (docs_url !== undefined && docs_url !== null) {
            if (typeof docs_url !== 'string') return res.status(400).json({ error: 'docs_url must be a string or null.' });
            if (docs_url.length > 2048) return res.status(400).json({ error: 'docs_url too long (max 2048).' });
        }
        if (youtube_link !== undefined && youtube_link !== null) {
            if (typeof youtube_link !== 'string') return res.status(400).json({ error: 'youtube_link must be a string or null.' });
            if (youtube_link.length > 2048) return res.status(400).json({ error: 'youtube_link too long (max 2048).' });
        }
        if (importance !== undefined && importance !== null) {
            const n = parseInt(importance, 10);
            if (isNaN(n) || n < 1 || n > 10) return res.status(400).json({ error: 'importance must be an integer 1–10.' });
        }
        if (difficulty !== undefined && difficulty !== null) {
            const n = parseInt(difficulty, 10);
            if (isNaN(n) || n < 1 || n > 10) return res.status(400).json({ error: 'difficulty must be an integer 1–10.' });
        }
        if (correct_answer !== undefined) {
            if (typeof correct_answer !== 'string' || !correct_answer.trim()) return res.status(400).json({ error: 'correct_answer must be a non-empty string.' });
        }
        if (youtube_keywords !== undefined && youtube_keywords !== null) {
            if (typeof youtube_keywords !== 'string') return res.status(400).json({ error: 'youtube_keywords must be a string or null.' });
        }

        const setClauses = [];
        const values = [];
        let idx = 1;

        // SECURITY NOTE: $${idx++} is a JS template literal that produces $1, $2 etc. at runtime —
        // correct PostgreSQL parameterized placeholder syntax. No user input is interpolated directly.
        if (docs_url       !== undefined) { setClauses.push(`docs_url       = $${idx++}`); values.push(docs_url    ?? null); }
        if (importance     !== undefined) { setClauses.push(`importance     = $${idx++}`); values.push(importance  !== null ? parseInt(importance,  10) : null); }
        if (difficulty     !== undefined) { setClauses.push(`difficulty     = $${idx++}`); values.push(difficulty  !== null ? parseInt(difficulty,  10) : null); }
        if (youtube_link     !== undefined) { setClauses.push(`youtube_link     = $${idx++}`); values.push(youtube_link     ?? null); }
        if (youtube_keywords !== undefined) { setClauses.push(`youtube_keywords = $${idx++}`); values.push(youtube_keywords ?? null); }
        if (correct_answer   !== undefined) { setClauses.push(`correct_answer   = $${idx++}`); values.push(correct_answer.trim()); }

        if (setClauses.length === 0) return res.status(400).json({ error: 'No fields to update.' });
        values.push(questionId);

        try {
            const { rows } = await pool.query(
                // SECURITY NOTE: $${idx} here is the final parameter index after all SET clauses — correctly targets the row by id.
                `UPDATE questions SET ${setClauses.join(', ')} WHERE id = $${idx} RETURNING id, docs_url, importance, difficulty, youtube_link, youtube_keywords, correct_answer`,
                values
            );
            if (!rows.length) return res.status(404).json({ error: 'Question not found.' });
            res.json(rows[0]);
        } catch (err) {
            console.error('[adminQuestions] PATCH metadata error:', err.message);
            res.status(500).json({ error: 'Failed to update question.' });
        }
    });

    return router;
};
