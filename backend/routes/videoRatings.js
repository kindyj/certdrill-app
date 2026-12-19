const express = require('express');
const resolveUser = require('../middleware/resolveUser');

module.exports = (pool) => {
  const router = express.Router();

  // GET /api/video-ratings/:questionId
  // Returns aggregate score + calling user's vote for both video types
  router.get('/video-ratings/:questionId', async (req, res) => {
    const questionId = parseInt(req.params.questionId, 10);
    try {
      const userId = await resolveUser(req, pool);

      const result = await pool.query(
        `SELECT
           video_type,
           COALESCE(SUM(vote), 0) AS score,
           MAX(CASE WHEN user_id = $1 THEN vote ELSE NULL END) AS user_vote
         FROM video_ratings
         WHERE question_id = $2
         GROUP BY video_type`,
        [userId, questionId]
      );

      const data = { short: { score: 0, userVote: null }, top: { score: 0, userVote: null } };
      for (const row of result.rows) {
        if (row.video_type === 'short' || row.video_type === 'top') {
          data[row.video_type] = {
            score: parseInt(row.score, 10),
            userVote: row.user_vote !== null ? parseInt(row.user_vote, 10) : null,
          };
        }
      }

      return res.json(data);
    } catch (err) {
      console.error('Error fetching video ratings:', err);
      return res.status(500).json({ error: 'Database query error' });
    }
  });

  // POST /api/video-ratings
  // Body: { questionId, videoType, vote }  vote: 1 | -1 | 0 (0 = delete)
  // Returns: { vote, score }
  router.post('/video-ratings', async (req, res) => {
    const { questionId, videoType, vote } = req.body;

    if (!questionId || !videoType || !['short', 'top'].includes(videoType)) {
      return res.status(400).json({ error: 'Invalid request body' });
    }
    if (![1, -1, 0].includes(vote)) {
      return res.status(400).json({ error: 'vote must be 1, -1, or 0' });
    }

    try {
      const userId = await resolveUser(req, pool);

      if (vote === 0) {
        await pool.query(
          'DELETE FROM video_ratings WHERE user_id = $1 AND question_id = $2 AND video_type = $3',
          [userId, questionId, videoType]
        );
      } else {
        await pool.query(
          `INSERT INTO video_ratings (user_id, question_id, video_type, vote)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT ON CONSTRAINT uq_video_ratings_user_question_type
           DO UPDATE SET vote = EXCLUDED.vote`,
          [userId, questionId, videoType, vote]
        );
      }

      const scoreResult = await pool.query(
        'SELECT COALESCE(SUM(vote), 0) AS score FROM video_ratings WHERE question_id = $1 AND video_type = $2',
        [questionId, videoType]
      );
      const score = parseInt(scoreResult.rows[0].score, 10);

      return res.json({ vote: vote === 0 ? null : vote, score });
    } catch (err) {
      console.error('Error submitting video rating:', err);
      return res.status(500).json({ error: 'Database query error' });
    }
  });

  return router;
};
