const express = require('express');
const resolveUser = require('../middleware/resolveUser');
const fetchTopYouTubeVideo = require('../functions/callYoutube');
const fetchTopYouTubeVideoShort = require('../functions/callYoutubeShort');
const { scheduleOnAnswer, scheduleOnConfidence } = require('../functions/srs');
const { latestConfidence } = require('../functions/latestConfidence');
const { isLimited, claimQuestion } = require('../functions/freeQuestionLimit');

// Both study queries return `last_confidence`, the learner's latest confidence in the
// question (functions/latestConfidence.js), for display: Study's "Previous" label and
// pace bars. `best_confidence`, the highest rating ever given, only breaks ties in the
// order and is not returned.

// The columns both study queries return for a question. A field both routes should send
// is added here. Each query must provide `q`, `t` (a topic) and `la` (last_answered).
const STUDY_QUESTION_COLUMNS = `
    q.id,
    q.question_text,
    q.options,
    q.correct_answer,
    q.explanation,
    q.incorrect_explanations,
    q.topic_id,
    q.youtube_keywords,
    q.youtube_link,
    q.short_youtube_video,
    q.lab_guide,
    q.example,
    q.last_validated,
    q.last_validity_note,
    q.docs_url,
    q.key_terms,
    t.lab_guide_viable,
    COALESCE(la.last_answered_at, '1970-01-01') AS last_answered_at,
    COALESCE(la.last_confidence, 0) AS last_confidence`;

const getQuestionsQuery = `
WITH last_answered AS (
    SELECT
        question_id,
        MAX(answered_at) AS last_answered_at,
        MAX(confidence) AS best_confidence,
        ${latestConfidence('user_answers')} AS last_confidence
    FROM
        user_answers
    WHERE
        user_id = $1
    GROUP BY
        question_id
)
SELECT${STUDY_QUESTION_COLUMNS}
FROM
    topic_questions tq   -- the questions this topic serves, its own and shared ones
JOIN
    questions q
ON
    q.id = tq.question_id
LEFT JOIN
    last_answered la
ON
    q.id = la.question_id
LEFT JOIN
    topics t
ON
    tq.topic_id = t.id
LEFT JOIN
    user_question_srs s
ON
    s.user_id = $1 AND s.question_id = q.id
WHERE
    tq.topic_id = $2
    AND q.deleted_at IS NULL   -- issue #61: never serve a soft-deleted question
ORDER BY
    -- issue #28: due & never-scheduled questions first, then most-overdue. A row
    -- with no schedule (unseen, or answered before SRS existed) is treated as
    -- due-now. best_confidence is only a tiebreak.
    (s.next_review_at IS NULL OR s.next_review_at <= NOW()) DESC,
    COALESCE(s.next_review_at, '1970-01-01') ASC,
    COALESCE(la.best_confidence, 0) ASC,
    COALESCE(la.last_answered_at, '1970-01-01') ASC;
`;

// Study Everything mixes topics, so each question also names where it is from.
const RANDOM_QUESTION_COLUMNS = `${STUDY_QUESTION_COLUMNS},
    t.name            AS topic_name,
    g.name            AS group_name,
    d.name            AS domain_name`;

// `filter` is extra SQL for the WHERE clause.
const randomQuestionsQuery = ({ columns = RANDOM_QUESTION_COLUMNS, filter = '', limit = '' }) => `
WITH last_answered AS (
    SELECT
        question_id,
        MAX(answered_at)  AS last_answered_at,
        MAX(confidence)   AS best_confidence,
        ${latestConfidence('user_answers')} AS last_confidence
    FROM user_answers
    WHERE user_id = $1
    GROUP BY question_id
)
SELECT${columns}
FROM questions q
LEFT  JOIN last_answered la ON q.id = la.question_id
INNER JOIN topics  t ON q.topic_id  = t.id
INNER JOIN groups  g ON t.group_id  = g.id
INNER JOIN domains d ON g.domain_id = d.id
LEFT  JOIN user_question_srs s ON s.user_id = $1 AND s.question_id = q.id
WHERE q.deleted_at IS NULL   -- issue #61: never serve a soft-deleted question${filter}
ORDER BY
    -- issue #28: due & never-scheduled questions fill the LIMIT 50 sample first,
    -- so a lapsed question can no longer fall outside it. RANDOM() shuffles only
    -- within a band and best_confidence.
    (s.next_review_at IS NULL OR s.next_review_at <= NOW()) DESC,
    COALESCE(la.best_confidence, 0) ASC,
    RANDOM()${limit}
`;

const getRandomQuestionsQuery = randomQuestionsQuery({ limit: `
LIMIT 50` });
// For a user with a daily limit: every question Study Everything could send, in order, and
// then the one chosen from them.
const getRandomQuestionIdsQuery = randomQuestionsQuery({ columns: `
    q.id` });
const getRandomQuestionByIdQuery = randomQuestionsQuery({ filter: `
  AND q.id = $2` });

const idsOf = (rows) => rows.map((row) => row.id);

module.exports = (pool) => {
  const router = express.Router();

  // Every question a study route sends goes through these two, which apply the free daily
  // limit (../functions/freeQuestionLimit.js). Each resolves to { questions } to send, or
  // to { refusal }, the body of a 402, when the limit is reached and leaves nothing to
  // send. A user without a limit gets the query's rows as they are; a limited user gets a
  // list of at most one.
  const topicQuestions = async (userId, topicId) => {
    const limited = await isLimited(pool, userId);
    const { rows } = await pool.query(getQuestionsQuery, [userId, topicId]);
    if (!limited) return { questions: rows };
    const { questionId, refusal } = await claimQuestion(pool, userId, idsOf(rows));
    return { refusal, questions: rows.filter((row) => row.id === questionId) };
  };

  const randomQuestions = async (userId) => {
    if (!(await isLimited(pool, userId))) {
      const { rows } = await pool.query(getRandomQuestionsQuery, [userId]);
      return { questions: rows };
    }
    const candidates = await pool.query(getRandomQuestionIdsQuery, [userId]);
    const { questionId, refusal } = await claimQuestion(pool, userId, idsOf(candidates.rows));
    const { rows } = await pool.query(getRandomQuestionByIdQuery, [userId, questionId]);
    return { refusal, questions: rows };
  };

  // GET random questions across all topics, ordered by confidence/last answered
  router.get('/questions/random', async (req, res) => {
    try {
      const userId = await resolveUser(req, pool);
      const { questions, refusal } = await randomQuestions(userId);
      if (refusal) return res.status(402).json(refusal);
      return res.json(questions);
    } catch (error) {
      console.error('Error fetching random questions:', error);
      res.status(500).json({ error: 'Database query error' });
    }
  });

  // POST — fetch and store YouTube links for a question missing them
  router.post('/questions/:questionId/fetch-youtube', async (req, res) => {
    const questionId = parseInt(req.params.questionId, 10);
    if (isNaN(questionId)) return res.status(400).json({ error: 'Invalid question ID' });
    try {
      await resolveUser(req, pool); // auth check only
      const qResult = await pool.query(
        `SELECT youtube_keywords, question_text, youtube_link, short_youtube_video, blacklisted_video_ids
           FROM questions WHERE id = $1 AND deleted_at IS NULL`,
        [questionId]
      );
      if (!qResult.rows.length) return res.status(404).json({ error: 'Question not found' });
      const {
        youtube_keywords,
        question_text,
        youtube_link: cachedTop,
        short_youtube_video: cachedShort,
        blacklisted_video_ids: blacklisted,
      } = qResult.rows[0];

      // issue #95: fetch only the links this question does not already have.
      const searchQuery = youtube_keywords || question_text.substring(0, 120);
      // Respect the admin blacklist. adminVideos.js passes these when it replaces
      // a video; this route did not, so it could re-store the exact video an
      // admin had just condemned.
      const excludeIds = blacklisted || [];
      const [topVideo, shortVideo] = await Promise.all([
        cachedTop ? null : fetchTopYouTubeVideo(searchQuery, excludeIds),
        cachedShort ? null : fetchTopYouTubeVideoShort(searchQuery, excludeIds),
      ]);

      // issue #95: write only the columns this request fetched. A helper returns
      // null when it finds nothing, and COALESCE keeps any link already stored, so a
      // failed fetch never clears a cached link. Echoing the cached value back is
      // avoided because it could overwrite a concurrent admin blacklist
      // (adminVideos.js clears the column).
      const fetchedTop = topVideo?.link ?? null;
      const fetchedShort = shortVideo?.link ?? null;
      if (fetchedTop || fetchedShort) {
        await pool.query(
          `UPDATE questions
              SET youtube_link = COALESCE($1, youtube_link),
                  short_youtube_video = COALESCE($2, short_youtube_video)
            WHERE id = $3`,
          [fetchedTop, fetchedShort, questionId]
        );
      }
      return res.json({
        youtube_link: cachedTop || fetchedTop,
        short_youtube_video: cachedShort || fetchedShort,
      });
    } catch (error) {
      console.error('Error fetching YouTube links:', error);
      res.status(500).json({ error: 'Failed to fetch YouTube links' });
    }
  });

  // GET questions + goal for a topic in one round-trip
  router.get('/questions/:topicId/with-goal', async (req, res) => {
    const topicId = parseInt(req.params.topicId, 10);
    if (isNaN(topicId)) return res.status(400).json({ error: 'Invalid topic ID' });
    try {
      const userId = await resolveUser(req, pool);
      const [{ questions, refusal }, goalResult] = await Promise.all([
        topicQuestions(userId, topicId),
        pool.query(
          'SELECT goal_date, start_date FROM goals WHERE topic = $1 AND user_id = $2 LIMIT 1',
          [topicId, userId]
        ),
      ]);
      if (refusal) return res.status(402).json(refusal);
      return res.json({ questions, goal: goalResult.rows[0] || {} });
    } catch (error) {
      console.error('Error fetching topic study data:', error);
      res.status(500).json({ error: 'Database query error' });
    }
  });

  // GET questions by topic ID, ordered by last answered
  router.get('/questions/:topicId', async (req, res) => {
    const topicId = parseInt(req.params.topicId, 10);
    if (isNaN(topicId)) return res.status(400).json({ error: 'Invalid topic ID' });
    try {
      const userId = await resolveUser(req, pool);
      const { questions, refusal } = await topicQuestions(userId, topicId);
      if (refusal) return res.status(402).json(refusal);
      return res.json(questions);
    } catch (error) {
      console.error('Error fetching questions:', error);
      res.status(500).json({ error: 'Database query error' });
    }
  });

  // POST — record a user's answer
  router.post('/questions/:questionId', async (req, res) => {
    const questionId = parseInt(req.params.questionId, 10);
    const { answer, is_correct } = req.body;

    // is_correct comes from the client; require a real boolean.
    if (typeof is_correct !== 'boolean') {
      return res.status(400).json({ error: 'is_correct must be a boolean.' });
    }

    try {
      const userId = await resolveUser(req, pool);
      const result = await pool.query(
        'INSERT INTO user_answers (user_id, question_id, selected_answer, is_correct) VALUES ($1, $2, $3, $4) RETURNING id',
        [userId, questionId, answer, is_correct]
      );
      const userAnswerId = result.rows[0].id;

      // issue #28: schedule the next review. Wrong -> due now; correct -> a
      // default schedule the confidence POST later refines. Best-effort: a
      // scheduling error is logged and never fails the recorded answer.
      try {
        await scheduleOnAnswer(pool, userId, questionId, is_correct);
      } catch (srsError) {
        console.error('[srs] scheduleOnAnswer failed (non-fatal):', srsError.message);
      }

      return res.status(201).json({ message: 'Answer submitted successfully.', userAnswerId });
    } catch (error) {
      console.error('Error submitting answer:', error);
      res.status(500).json({ error: 'Database query error' });
    }
  });

  // POST — record confidence level for most recent answer
  router.post('/confidence/:questionId', async (req, res) => {
    const questionId = parseInt(req.params.questionId, 10);
    const { confidence } = req.body;

    // Documented as a 1-3 scale (Low/Medium/High) but the column is a bare integer
    // with no CHECK, so an out-of-range value persisted and then skewed that user's
    // own progress bars and study ordering (ORDER BY COALESCE(best_confidence, 0)).
    if (!Number.isInteger(confidence) || confidence < 1 || confidence > 3) {
      return res.status(400).json({ error: 'confidence must be an integer between 1 and 3.' });
    }

    try {
      const userId = await resolveUser(req, pool);
      await pool.query(
        `UPDATE user_answers SET confidence = $1
         WHERE id = (
           SELECT id FROM user_answers
           WHERE user_id = $2 AND question_id = $3
           ORDER BY answered_at DESC LIMIT 1
         )`,
        [confidence, userId, questionId]
      );

      // issue #28: refine the review schedule from the actual rating (this call
      // only fires on a correct answer). Best-effort, same rationale as the
      // answer POST above.
      try {
        await scheduleOnConfidence(pool, userId, questionId, confidence);
      } catch (srsError) {
        console.error('[srs] scheduleOnConfidence failed (non-fatal):', srsError.message);
      }

      return res.json({ message: 'Confidence level recorded successfully' });
    } catch (error) {
      console.error('Error submitting confidence:', error);
      res.status(500).json({ error: 'Database query error' });
    }
  });

  // POST — flag a question (any authenticated user)
  router.post('/questions/:questionId/flag', async (req, res) => {
    const { questionId } = req.params;
    const { message } = req.body;

    // typeof, not truthiness: reject a non-string message with 400 before calling
    // .trim(). See #68.
    if (typeof message !== 'string' || !message.trim()) {
      return res.status(400).json({ error: 'message is required.' });
    }
    if (message.length > 1000) {
      return res.status(400).json({ error: 'Message too long (max 1000 characters).' });
    }

    try {
      const { rows } = await pool.query(
        'SELECT id, question_text FROM questions WHERE id = $1', [questionId]
      );
      if (!rows.length) return res.status(404).json({ error: 'Question not found.' });

      const userId = await resolveUser(req, pool);

      await pool.query(
        `INSERT INTO feedback (user_id, type, message, metadata)
         VALUES ($1, 'question_flag', $2, $3)`,
        [
          userId,
          message.trim(),
          JSON.stringify({ question_id: Number(questionId), question_text: rows[0].question_text }),
        ]
      );

      return res.status(201).json({ ok: true });
    } catch (err) {
      console.error('[questions] flag error:', err);
      return res.status(500).json({ error: 'Failed to submit flag.' });
    }
  });

  return router;
};
