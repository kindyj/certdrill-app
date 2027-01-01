import React, { useState, useEffect } from 'react';
import DOMPurify from 'dompurify';
import { useAuthFetch } from '../../hooks/useAuthFetch';
import { readJson } from '../../api/readJson';
import { settleWrite } from '../../api/settleWrite';
import { useRoles } from '../../context/RolesContext';

// A null score is one that could not be loaded. A vote the server accepts replaces it.
function scoreText(score) {
  if (score === null) return 'Votes not loaded';
  return score > 0 ? `+${score}` : score;
}

function FurtherLearning({ Question, selectedTopic }) {
  const { authFetch } = useAuthFetch();
  const { isAdmin } = useRoles();

  const [youtubeVideoID, setYoutubeVideoID] = useState('');
  const [shortVideoLink, setShortVideoLink] = useState('');
  const [labGuide, setLabGuide] = useState(null);
  const [loading, setLoading] = useState(false);
  const [ratings, setRatings] = useState({ short: { score: 0, userVote: null }, top: { score: 0, userVote: null } });
  const [comments, setComments] = useState([]);
  const [commentsNotLoaded, setCommentsNotLoaded] = useState(false);
  const [commentBody, setCommentBody] = useState('');
  const [commentLoading, setCommentLoading] = useState(false);
  const [viewerUserId, setViewerUserId] = useState(null);
  const [completions, setCompletions] = useState(new Set());
  const [completionsNotLoaded, setCompletionsNotLoaded] = useState(false);

  useEffect(() => {
    const extractVideoId = (url) => {
      try { return new URL(url).searchParams.get('v'); } catch { return null; }
    };
    setYoutubeVideoID(Question.youtube_link ? extractVideoId(Question.youtube_link) : null);
    setShortVideoLink(Question.short_youtube_video ? extractVideoId(Question.short_youtube_video) : null);
    setLabGuide(Question.lab_guide);
    setRatings({ short: { score: 0, userVote: null }, top: { score: 0, userVote: null } });
    setComments([]);
    setCommentsNotLoaded(false);
    setCommentBody('');
    setViewerUserId(null);
    setCompletions(new Set());
    setCompletionsNotLoaded(false);
    readJson(authFetch(`${process.env.REACT_APP_API_URL}/api/video-ratings/${Question.id}`))
      .then(data => setRatings(data))
      .catch(() => setRatings({ short: { score: null, userVote: null }, top: { score: null, userVote: null } }));
    readJson(authFetch(`${process.env.REACT_APP_API_URL}/api/comments/${Question.id}`))
      .then(d => { setComments(d.comments); setViewerUserId(d.viewer_user_id); })
      .catch(() => setCommentsNotLoaded(true));
    readJson(authFetch(`${process.env.REACT_APP_API_URL}/api/resource-completions/${Question.id}`))
      .then(d => setCompletions(new Set(d.completions)))
      .catch(() => setCompletionsNotLoaded(true));
  }, [Question]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleVote = (videoType, vote) => {
    const prev = ratings;
    setRatings(r => {
      const currentVote = r[videoType].userVote;
      const delta = vote === 0 ? -(currentVote || 0) : vote - (currentVote || 0);
      return { ...r, [videoType]: { score: r[videoType].score + delta, userVote: vote === 0 ? null : vote } };
    });
    settleWrite(
      authFetch(`${process.env.REACT_APP_API_URL}/api/video-ratings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ questionId: Question.id, videoType, vote }),
      }),
      'Your vote was not saved.'
    ).then(result => {
      if (!result.ok) {
        setRatings(prev);
        alert(result.message);
        return;
      }
      setRatings(r => ({ ...r, [videoType]: { score: result.data.score, userVote: result.data.vote } }));
    });
  };

  const submitComment = async (e) => {
    e.preventDefault();
    if (!commentBody.trim()) return;
    setCommentLoading(true);
    try {
      const res = await authFetch(`${process.env.REACT_APP_API_URL}/api/comments/${Question.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: commentBody.trim() }),
      });
      const data = await res.json();
      if (!res.ok) { alert(data.error || 'Failed to post comment.'); return; }
      setComments(prev => [...prev, data]);
      setCommentBody('');
    } finally {
      setCommentLoading(false);
    }
  };

  const deleteComment = async (commentId) => {
    const result = await settleWrite(
      authFetch(`${process.env.REACT_APP_API_URL}/api/comments/${commentId}`, { method: 'DELETE' }),
      'The comment was not deleted.'
    );
    if (!result.ok) {
      alert(result.message);
      return;
    }
    setComments(prev => prev.filter(c => c.id !== commentId));
  };

  const requestLabGuide = () => {
    setLoading(true);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 120000);
    settleWrite(
      authFetch(`${process.env.REACT_APP_API_URL}/api/labguides/chatgpt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ topicId: selectedTopic, topicAnswer: Question.correct_answer, questionId: Question.id }),
        signal: controller.signal,
      }),
      'The lab guide was not generated.'
    ).then((result) => {
      clearTimeout(timeoutId);
      setLoading(false);
      if (!result.ok) {
        alert(result.message);
        return;
      }
      setLabGuide(result.data.data);
    });
  };

  const toggleCompletion = async (resourceType) => {
    const isDone = completions.has(resourceType);
    setCompletions(prev => {
      const next = new Set(prev);
      isDone ? next.delete(resourceType) : next.add(resourceType);
      return next;
    });
    const request = isDone
      ? authFetch(`${process.env.REACT_APP_API_URL}/api/resource-completions/${Question.id}/${resourceType}`, { method: 'DELETE' })
      : authFetch(`${process.env.REACT_APP_API_URL}/api/resource-completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question_id: Question.id, resource_type: resourceType }),
      });
    const result = await settleWrite(request, 'Your progress was not saved.');
    if (!result.ok) {
      setCompletions(prev => {
        const next = new Set(prev);
        isDone ? next.add(resourceType) : next.delete(resourceType);
        return next;
      });
      alert(result.message);
    }
  };

  if (!Question) return null;

  return (
    <div className="further-learning">

      {completionsNotLoaded && (
        <p className="further-comments-empty">Your Done ticks could not be loaded.</p>
      )}

      {/* Videos */}
      {(shortVideoLink || youtubeVideoID) && (
        <>
          <p className="further-section-title">Watch</p>
          {Question?.youtube_keywords && (
            <p className="further-keywords">Keywords: {Question.youtube_keywords}</p>
          )}
          <div className="further-videos">
            {shortVideoLink && shortVideoLink !== youtubeVideoID && (
              <div className="further-video-block">
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <p className="further-video-label">Short · Under 4 min</p>
                  <label className="further-resource-check">
                    <input type="checkbox" checked={completions.has('short_video')} onChange={() => toggleCompletion('short_video')} />
                    Done
                  </label>
                </div>
                <iframe
                  className="further-video-iframe"
                  title="Short YouTube video"
                  src={`https://www.youtube-nocookie.com/embed/${shortVideoLink}`}
                  frameBorder="0"
                  allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                  referrerPolicy="strict-origin-when-cross-origin"
                  allowFullScreen
                />
                <div className="further-video-rating">
                  <button
                    className={`further-vote-btn${ratings.short.userVote === 1 ? ' active' : ''}`}
                    onClick={() => handleVote('short', ratings.short.userVote === 1 ? 0 : 1)}
                  >👍</button>
                  <span className="further-vote-score">{scoreText(ratings.short.score)}</span>
                  <button
                    className={`further-vote-btn${ratings.short.userVote === -1 ? ' active' : ''}`}
                    onClick={() => handleVote('short', ratings.short.userVote === -1 ? 0 : -1)}
                  >👎</button>
                </div>
              </div>
            )}
            {youtubeVideoID && (
              <div className="further-video-block">
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <p className="further-video-label">Top Video</p>
                  <label className="further-resource-check">
                    <input type="checkbox" checked={completions.has('video')} onChange={() => toggleCompletion('video')} />
                    Done
                  </label>
                </div>
                <iframe
                  className="further-video-iframe"
                  title="YouTube video"
                  src={`https://www.youtube-nocookie.com/embed/${youtubeVideoID}`}
                  frameBorder="0"
                  allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                  referrerPolicy="strict-origin-when-cross-origin"
                  allowFullScreen
                />
                <div className="further-video-rating">
                  <button
                    className={`further-vote-btn${ratings.top.userVote === 1 ? ' active' : ''}`}
                    onClick={() => handleVote('top', ratings.top.userVote === 1 ? 0 : 1)}
                  >👍</button>
                  <span className="further-vote-score">{scoreText(ratings.top.score)}</span>
                  <button
                    className={`further-vote-btn${ratings.top.userVote === -1 ? ' active' : ''}`}
                    onClick={() => handleVote('top', ratings.top.userVote === -1 ? 0 : -1)}
                  >👎</button>
                </div>
              </div>
            )}
          </div>
        </>
      )}

      {/* Docs */}
      {Question.docs_url && (
        <div className="further-docs">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <p className="further-section-title">Docs</p>
            <label className="further-resource-check">
              <input type="checkbox" checked={completions.has('docs')} onChange={() => toggleCompletion('docs')} />
              Done
            </label>
          </div>
          <a className="further-docs-link" href={Question.docs_url} target="_blank" rel="noopener noreferrer">
            Documentation ↗
          </a>
        </div>
      )}

      {/* Lab guide */}
      {Question.lab_guide_viable !== false && (
        <>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <p className="further-section-title">Lab Guide</p>
            {labGuide && (
              <label className="further-resource-check">
                <input type="checkbox" checked={completions.has('lab')} onChange={() => toggleCompletion('lab')} />
                Done
              </label>
            )}
          </div>
          {labGuide ? (
            <div
              className="further-lab-guide"
              dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(labGuide, { FORBID_ATTR: ['style'] }) }}
            />
          ) : loading ? (
            <div className="further-lab-progress">
              <div className="further-lab-progress-fill" />
              <span className="further-lab-progress-label">Generating lab guide…</span>
            </div>
          ) : (
            <button className="further-lab-generate-btn" onClick={requestLabGuide}>
              + Generate Lab Guide (~60s)
            </button>
          )}
        </>
      )}

      {/* Comments */}
      <p className="further-section-title">Comments</p>
      <div className="further-comments">
        {commentsNotLoaded && (
          <p className="further-comments-empty">Comments could not be loaded.</p>
        )}
        {!commentsNotLoaded && comments.length === 0 && (
          <p className="further-comments-empty">No comments yet. Be the first!</p>
        )}
        {comments.map(c => (
          <div key={c.id} className="further-comment-item">
            <div className="further-comment-meta">
              <span className="further-comment-author">User #{c.user_id}</span>
              <span className="further-comment-date">
                {new Date(c.created_at).toLocaleDateString()}
              </span>
              {(c.user_id === viewerUserId || isAdmin) && (
                <button className="further-comment-delete" onClick={() => deleteComment(c.id)}>Delete</button>
              )}
            </div>
            <p className="further-comment-body">{c.body}</p>
          </div>
        ))}
        <form className="further-comment-form" onSubmit={submitComment}>
          <textarea
            className="further-comment-input"
            placeholder="Add a comment…"
            value={commentBody}
            onChange={e => setCommentBody(e.target.value)}
            maxLength={1000}
            data-form-type="other"
          />
          <button className="further-comment-submit" type="submit" disabled={commentLoading || !commentBody.trim()}>
            {commentLoading ? 'Posting…' : 'Post'}
          </button>
        </form>
      </div>

    </div>
  );
}

export default FurtherLearning;
