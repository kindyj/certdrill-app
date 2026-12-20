const express = require('express');
const adminOnly = require('../middleware/adminOnly');
const getEmbeddings = require('../functions/getEmbeddingsFromOpenAI');
const { validateTopicFields } = require('../functions/validateTopicFields');
const { adminWriteLimiter } = require('../middleware/aiLimiters');
const { TOPIC_LIVE_QUESTIONS_JOIN_SQL, TOPIC_LIVE_QUESTION_COUNT_SQL } = require('../functions/topicTarget');

module.exports = (pool) => {
  const router = express.Router();

  // GET /api/admin/topics — all topics with group + domain names
  router.get('/admin/topics', adminOnly(pool), async (req, res) => {
    try {
      const { rows } = await pool.query(`
        SELECT t.*, g.name AS group_name, d.name AS domain_name,
               ${TOPIC_LIVE_QUESTION_COUNT_SQL} AS question_count
        FROM topics t
        JOIN groups g ON g.id = t.group_id
        JOIN domains d ON d.id = g.domain_id
        ${TOPIC_LIVE_QUESTIONS_JOIN_SQL}
        WHERE t.deleted_at IS NULL
        GROUP BY t.id, g.name, d.name
        ORDER BY d.name, g.name, t.name
      `);
      res.json(rows);
    } catch (err) {
      console.error('[adminTopics] GET error:', err.message);
      res.status(500).json({ error: 'Failed to fetch topics.' });
    }
  });

  // PATCH /api/admin/topics/:id — update editable fields
  //
  // The limiter is applied HERE, on the route, not as a prefix mount in server.js.
  // Two reasons: (1) an `app.use('/api/admin/topics', ...)` prefix would also throttle
  // the plain GET list above, which makes no paid call and must stay free; (2) server.js
  // mounts THIS router at a bare '/api' and registers it BEFORE the '/api/admin/topics'
  // mount used by adminTopicsMerge, so a prefix limiter added there would never be
  // reached by this handler anyway.
  //
  // adminOnly runs FIRST so a non-admin's 403 never spends an admin's budget — which
  // matters now that this limiter charges on admission. (Issue #77.)
  router.patch('/admin/topics/:id', adminOnly(pool), adminWriteLimiter, async (req, res) => {
    const topicId = parseInt(req.params.id, 10);
    if (isNaN(topicId)) return res.status(400).json({ error: 'Invalid topic id.' });

    const { name, vendor, examnumber, expected_exam_questions, official_url, lab_guide_viable } = req.body;

    // Shared with the merge endpoint — see functions/validateTopicFields.js
    const validationError = validateTopicFields(req.body);
    if (validationError) return res.status(400).json({ error: validationError });

    // Regenerate the embedding only when the name ACTUALLY changes.
    //
    // The old guard was `name !== undefined` — i.e. "the request body mentioned a name",
    // NOT "the name is different". Both frontend callers (TopicsTab.js:55 and
    // NewTopicModal.js:63) unconditionally include `name` in the PATCH body, so every
    // admin save bought a fresh paid OpenAI embedding for a byte-identical string —
    // including a save that only edited official_url or lab_guide_viable. Comparing
    // against the stored row removes most of this endpoint's spend outright, which is a
    // better outcome than merely capping it. (Issue #77.)
    //
    // Safe to .trim(): validateTopicFields above already returned 400 unless `name` is a
    // non-empty string, so this cannot throw the way issue #68 described.
    const updates = { name, vendor, examnumber, expected_exam_questions, official_url, lab_guide_viable };
    if (updates.name !== undefined) {
      // Keep this await inside try/catch so a database error returns 500.
      let currentRows;
      try {
        ({ rows: currentRows } = await pool.query(
          'SELECT name, embedding IS NULL AS embedding_missing FROM topics WHERE id = $1',
          [topicId],
        ));
      } catch (err) {
        console.error('[adminTopics] PATCH name lookup error:', err.message);
        return res.status(500).json({ error: 'Failed to update topic.' });
      }
      if (currentRows.length === 0) return res.status(404).json({ error: 'Topic not found.' });

      // Regenerate on a real rename, and also when the stored embedding is missing,
      // so saving a topic repairs a NULL embedding.
      const renamed = currentRows[0].name !== updates.name.trim();
      if (renamed || currentRows[0].embedding_missing) {
        try {
          updates.embedding = await getEmbeddings(updates.name);
        } catch (_) {
          // The embedding call failed on a genuine rename. Do NOT leave the previous
          // name's vector attached to the new name — topics.embedding is read by
          // /admin/topics/similar, the duplicate check, and newTopic.js dedup, so a
          // silently stale vector gives wrong answers forever. Null it instead: that is
          // honest, and it is the one state /backfill-embeddings can repair.
          if (renamed) updates.embedding = null;
        }
      }
    }

    // Build SET clause dynamically
    const setClauses = [];
    const values = [];
    let idx = 1;

    // SECURITY NOTE: $${idx++} is a JS template literal that produces $1, $2 etc. at runtime —
    // correct PostgreSQL parameterized placeholder syntax. No user input is interpolated directly.
    if (name !== undefined)                 { setClauses.push(`name = $${idx++}`);                   values.push(name.trim()); }
    if (vendor !== undefined)               { setClauses.push(`vendor = $${idx++}`);                 values.push(vendor); }
    if (examnumber !== undefined)           { setClauses.push(`examnumber = $${idx++}`);              values.push(examnumber); }
    if (expected_exam_questions !== undefined){ setClauses.push(`expected_exam_questions = $${idx++}`);   values.push(parseInt(expected_exam_questions, 10)); }
    if (official_url !== undefined)         { setClauses.push(`official_url = $${idx++}`);            values.push(official_url ?? null); }
    if (lab_guide_viable !== undefined)     { setClauses.push(`lab_guide_viable = $${idx++}`);        values.push(lab_guide_viable); }
    if (updates.embedding !== undefined)    { setClauses.push(`embedding = $${idx++}`);               values.push(updates.embedding); }

    if (setClauses.length === 0) return res.status(400).json({ error: 'No fields to update.' });

    values.push(topicId);

    try {
      const result = await pool.query(
        // SECURITY NOTE: $${idx} here is the final parameter index after all SET clauses — correctly targets the row by id.
        `UPDATE topics SET ${setClauses.join(', ')} WHERE id = $${idx} RETURNING *`,
        values
      );
      if (result.rows.length === 0) return res.status(404).json({ error: 'Topic not found.' });
      return res.json(result.rows[0]);
    } catch (err) {
      if (err.code === '23505') return res.status(409).json({ error: 'A topic with that name already exists.' });
      console.error('[adminTopics] PATCH error:', err.message);
      res.status(500).json({ error: 'Failed to update topic.' });
    }
  });

  return router;
};
