const express = require('express');
const youtubeClient = require('../functions/youtubeClient');
const adminOnly = require('../middleware/adminOnly');
const fetchTopYouTubeVideo = require('../functions/callYoutube');
const fetchTopYouTubeVideoShort = require('../functions/callYoutubeShort');

module.exports = (pool) => {
  const router = express.Router();

  // POST /api/admin/blacklist-video
  // Body: { questionId, videoType, feedbackId }
  router.post('/admin/blacklist-video', adminOnly(pool), async (req, res) => {
    const { questionId, videoType, feedbackId } = req.body;

    if (!questionId || !videoType) {
      return res.status(400).json({ error: 'questionId and videoType are required.' });
    }
    if (videoType !== 'short' && videoType !== 'top') {
      return res.status(400).json({ error: 'videoType must be "short" or "top".' });
    }

    try {
      // 1. Load question row
      const qResult = await pool.query(
        'SELECT youtube_link, short_youtube_video, youtube_keywords, blacklisted_video_ids FROM questions WHERE id = $1',
        [questionId]
      );
      if (qResult.rows.length === 0) {
        return res.status(404).json({ error: 'Question not found.' });
      }
      const question = qResult.rows[0];

      const VIDEO_COL = { short: 'short_youtube_video', top: 'youtube_link' };
      const videoUrlCol = VIDEO_COL[videoType];
      const currentUrl = question[videoUrlCol];

      // 2. Extract current video ID from URL
      let currentVideoId = null;
      if (currentUrl) {
        try {
          currentVideoId = new URL(currentUrl).searchParams.get('v');
        } catch {
          // malformed URL — skip blacklisting this ID
        }
      }

      // 3. Append to blacklisted_video_ids (only if we have an ID to blacklist)
      let updatedExcludeIds = question.blacklisted_video_ids || [];
      if (currentVideoId && !updatedExcludeIds.includes(currentVideoId)) {
        await pool.query(
          'UPDATE questions SET blacklisted_video_ids = array_append(blacklisted_video_ids, $1) WHERE id = $2',
          [currentVideoId, questionId]
        );
        updatedExcludeIds = [...updatedExcludeIds, currentVideoId];
      }

      // 4. Re-fetch YouTube skipping blacklisted IDs
      const keywords = question.youtube_keywords || '';
      let newVideo = null;
      if (videoType === 'short') {
        newVideo = await fetchTopYouTubeVideoShort(keywords, updatedExcludeIds);
      } else {
        newVideo = await fetchTopYouTubeVideo(keywords, updatedExcludeIds);
      }

      const newVideoUrl = newVideo ? newVideo.link : null;

      // 5. Update the question's video URL column
      await pool.query(
        `UPDATE questions SET ${videoUrlCol} = $1 WHERE id = $2`,
        [newVideoUrl, questionId]
      );

      // 6. Reset ratings for this question+type
      await pool.query(
        'DELETE FROM video_ratings WHERE question_id = $1 AND video_type = $2',
        [questionId, videoType]
      );

      // 7. Mark feedback as addressed if provided
      if (feedbackId) {
        await pool.query(
          "UPDATE feedback SET status = 'addressed' WHERE id = $1",
          [feedbackId]
        );
      }

      return res.json({ ok: true, newVideoUrl });
    } catch (err) {
      console.error('[adminVideos] blacklist-video error:', err);
      return res.status(500).json({ error: 'Failed to blacklist and replace video.' });
    }
  });

  // POST /api/admin/fix-non-embeddable
  // Scans all questions, finds non-embeddable youtube_link / short_youtube_video, re-fetches them.
  router.post('/admin/fix-non-embeddable', adminOnly(pool), async (req, res) => {
    const API_KEY = process.env.YOUTUBE_API_KEY;
    if (!API_KEY) return res.status(500).json({ error: 'YOUTUBE_API_KEY not set.' });

    try {
      const { rows } = await pool.query(
        `SELECT id, youtube_keywords, youtube_link, short_youtube_video, blacklisted_video_ids
         FROM questions
         WHERE deleted_at IS NULL
           AND (youtube_link IS NOT NULL OR short_youtube_video IS NOT NULL)`
      );

      const extractId = (url) => {
        try { return new URL(url).searchParams.get('v'); } catch { return null; }
      };

      // Collect all unique video IDs to check in bulk (YouTube allows up to 50 per request)
      const idToQuestions = {}; // videoId -> [{ questionId, field }]
      for (const row of rows) {
        for (const field of ['youtube_link', 'short_youtube_video']) {
          const vid = row[field] ? extractId(row[field]) : null;
          if (!vid) continue;
          if (!idToQuestions[vid]) idToQuestions[vid] = [];
          idToQuestions[vid].push({ questionId: row.id, field });
        }
      }

      const allIds = Object.keys(idToQuestions);
      const nonEmbeddable = new Set();

      // Batch check embeddability in groups of 50
      for (let i = 0; i < allIds.length; i += 50) {
        const batch = allIds.slice(i, i + 50);
        const statusRes = await youtubeClient.get(
          `https://www.googleapis.com/youtube/v3/videos?key=${API_KEY}&id=${batch.join(',')}&part=status`
        );
        const embeddableIds = new Set(
          (statusRes.data.items || []).filter(v => v.status.embeddable).map(v => v.id)
        );
        for (const vid of batch) {
          if (!embeddableIds.has(vid)) nonEmbeddable.add(vid);
        }
      }

      // Re-fetch videos for affected questions
      let fixed = 0;
      let failed = 0;
      const ALLOWED_VIDEO_COLS = ['youtube_link', 'short_youtube_video'];
      for (const row of rows) {
        const rowById = rows.find(r => r.id === row.id);
        const excludeIds = rowById.blacklisted_video_ids || [];

        for (const field of ALLOWED_VIDEO_COLS) {
          const vid = row[field] ? extractId(row[field]) : null;
          if (!vid || !nonEmbeddable.has(vid)) continue;

          const updatedExclude = excludeIds.includes(vid) ? excludeIds : [...excludeIds, vid];
          await pool.query(
            'UPDATE questions SET blacklisted_video_ids = $1 WHERE id = $2',
            [updatedExclude, row.id]
          );

          const keywords = row.youtube_keywords || '';
          const newVideo = field === 'short_youtube_video'
            ? await fetchTopYouTubeVideoShort(keywords, updatedExclude)
            : await fetchTopYouTubeVideo(keywords, updatedExclude);

          await pool.query(
            `UPDATE questions SET ${field} = $1 WHERE id = $2`,
            [newVideo ? newVideo.link : null, row.id]
          );

          newVideo ? fixed++ : failed++;
        }
      }

      return res.json({ scanned: rows.length, nonEmbeddableFound: nonEmbeddable.size, fixed, failed });
    } catch (err) {
      console.error('[adminVideos] fix-non-embeddable error:', err);
      return res.status(500).json({ error: 'Failed to fix non-embeddable videos.' });
    }
  });

  return router;
};
