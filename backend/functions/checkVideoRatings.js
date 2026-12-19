/**
 * Nightly cron task: find videos with aggregate rating ≤ -10 and raise a
 * system feedback alert so admins can decide whether to blacklist & replace.
 */
const checkVideoRatings = async (pool) => {
  // 1. Find question+video_type pairs where aggregate vote ≤ -10
  const flagged = await pool.query(`
    SELECT vr.question_id,
           vr.video_type,
           SUM(vr.vote) AS score,
           CASE vr.video_type
             WHEN 'short' THEN q.short_youtube_video
             ELSE q.youtube_link
           END AS video_url
    FROM video_ratings vr
    JOIN questions q ON q.id = vr.question_id AND q.deleted_at IS NULL
    GROUP BY vr.question_id, vr.video_type, q.short_youtube_video, q.youtube_link
    HAVING SUM(vr.vote) <= -10
  `);

  for (const row of flagged.rows) {
    const { question_id, video_type, score, video_url } = row;

    // 2. Skip if a pending video_rating alert already exists for this pair
    const existing = await pool.query(`
      SELECT 1 FROM feedback
      WHERE type = 'video_rating'
        AND status = 'pending'
        AND metadata->>'questionId' = $1
        AND metadata->>'videoType' = $2
      LIMIT 1
    `, [String(question_id), video_type]);

    if (existing.rows.length > 0) continue;

    // 3. Insert system feedback alert
    const message = `${video_type === 'short' ? 'Short' : 'Top'} video for question #${question_id} has a rating score of ${score}.`;
    const metadata = {
      questionId: question_id,
      videoType: video_type,
      score: Number(score),
      videoUrl: video_url || null,
    };

    await pool.query(
      `INSERT INTO feedback (user_id, type, message, metadata)
       VALUES (NULL, 'video_rating', $1, $2)`,
      [message, JSON.stringify(metadata)]
    );

    console.log(`[checkVideoRatings] Created alert for question #${question_id} (${video_type}), score ${score}`);
  }
};

module.exports = checkVideoRatings;
