import React, { useState, useEffect, useRef } from 'react';
import FurtherLearning from './FurtherLearning';
import GenerateButtons from './GenerateButtons';
import FreeTextAnswerForm from './FreeTextAnswerForm';
import { useAuthFetch } from '../../hooks/useAuthFetch';
import { useRoles } from '../../context/RolesContext';
import { readJson } from '../../api/readJson';
import { settleWrite } from '../../api/settleWrite';
import { isAllowanceSpent, isLimited, readDailyLimit } from '../../api/subscription';
import UpgradePrompt from '../../components/UpgradePrompt';

// Strip markdown link syntax [text](url) left by OpenAI citation injection
const stripMarkdownLinks = (text) =>
  typeof text === 'string' ? text.replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/g, '$1').replace(/\s*\(https?:\/\/\S+\)/g, '').trim() : text;

// How long an answer, a rating or Replace's delete waits for a reply.
const WRITE_TIMEOUT_MS = 15000;

// The server counts a user's questions by UTC day. `last_answered_at` is as it was when the
// question was sent, so this stays false for one answered for the first time today.
const utcDay = (date) => Math.floor(new Date(date).getTime() / 86400000);
const answeredThisUtcDay = (question) => utcDay(question.last_answered_at) === utcDay(new Date());

function QuestionsList({ questions, selectedTopic, selectedDomain, isRandomMode, onGenerateQuestion, generatingQuestion,
  isAdmin, onBatchGenerate, batchGenerating, batchProgress, goalPace, questionsLoading, loadFailed,
  onLimitReached, onQuestionsRead }) {
  const { authFetch } = useAuthFetch();
  const { generationPaused, paywall } = useRoles();
  const limited = isLimited(paywall);
  const allowanceSpent = isAllowanceSpent(paywall);
  const [loadingNext, setLoadingNext] = useState(false);
  // The next question was asked for and did not arrive, which says nothing about whether
  // the topic has more. Cleared when a new list or domain takes the card's place.
  const [nextNotLoaded, setNextNotLoaded] = useState(false);
  const prefetchRef = useRef(null);
  const [currentQuestion, setRandomQuestion] = useState(null);
  const [selectedAnswer, setSelectedAnswer] = useState('');
  const [isAnswerVisible, setIsAnswerVisible] = useState(false);
  const [answeredCorrectly, setAnsweredCorrectly] = useState(false);
  const [userAnswerId, setUserAnswerId] = useState(null);
  const [submittedConfidence, setSubmittedConfidence] = useState(false);
  const [showFurtherLearning, setShowFurtherLearning] = useState(false);
  // The latest confidence in each question, by question id: the loaded list's, updated by
  // each saved rating (its value) and each saved wrong answer (0), as the server does.
  const [confidenceById, setConfidenceById] = useState({});
  const [similarity, setSimilarity] = useState(null);
  const [sentTypedAnswer, setSentTypedAnswer] = useState(false);
  const [localAnsweredIds, setLocalAnsweredIds] = useState(new Set());
  const [fetchingYoutube, setFetchingYoutube] = useState(false);
  const [checkingValidity, setCheckingValidity] = useState(false);
  const [validityResult, setValidityResult] = useState(null);
  const [showValidityNote, setShowValidityNote] = useState(false);
  const [flagOpen, setFlagOpen] = useState(false);
  const [flagText, setFlagText] = useState('');
  const [flagSubmitting, setFlagSubmitting] = useState(false);
  const [flagDone, setFlagDone] = useState(false);
  const [flagError, setFlagError] = useState(null);
  const [answerSaving, setAnswerSaving] = useState(false);
  const [answerError, setAnswerError] = useState(null);
  const [confidenceSaving, setConfidenceSaving] = useState(false);
  const [confidenceError, setConfidenceError] = useState(null);
  const [adminError, setAdminError] = useState(null);
  // The question whose Replace delete has not been answered yet.
  const [replacingId, setReplacingId] = useState(null);
  // The confidence button to give focus back to if its rating is not saved.
  const refocusRef = useRef(null);

  // Goes up wherever the question on the card is replaced. Every request made for a question
  // notes the count first. One that finishes after the learner has moved on, even to the same
  // question loaded again, sees a different count and leaves the card alone.
  const questionLoadRef = useRef(0);
  // The topic shown now, for a request that finishes after a change of topic.
  const topicRef = useRef(selectedTopic);
  // The list confidenceById was started from.
  const questionsRef = useRef(questions);

  // Undefined while there is no card: a score can arrive just after a change of topic has
  // emptied it, and then selects nothing.
  const cardAnswer = currentQuestion?.correct_answer;
  useEffect(() => {
    if (cardAnswer !== undefined && similarity !== null && similarity >= 0.9) {
      setSelectedAnswer(cardAnswer);
    }
  }, [similarity, cardAnswer]);

  const parseQuestion = (question) => {
    if (!question) return null;
    return {
      ...question,
      options: typeof question.options === 'string' ? JSON.parse(question.options) : question.options,
      incorrect_explanations: typeof question.incorrect_explanations === 'string' ? JSON.parse(question.incorrect_explanations) : question.incorrect_explanations,
      key_terms: typeof question.key_terms === 'string' ? JSON.parse(question.key_terms) : (question.key_terms || []),
    };
  };

  // Puts what the server stored about a question on the card, whenever that question is the
  // one on it, so a question loaded again during the request does not show the old value.
  const updateCard = (id, change) => {
    setRandomQuestion(prev => (prev?.id === id ? { ...prev, ...change } : prev));
  };

  // A question ready for the card, with its options in random order.
  const prepareQuestion = (question) => {
    const parsed = parseQuestion(question);
    parsed.options = [...parsed.options].sort(() => Math.random() - 0.5);
    return parsed;
  };

  useEffect(() => {
    questionLoadRef.current += 1;
    questionsRef.current = questions;
    prefetchRef.current = null;
    setLoadingNext(false);
    setNextNotLoaded(false);
    if (questions && questions.length > 0) {
      setRandomQuestion(parseQuestion(questions[0]));
      setIsAnswerVisible(false);
    }
    setSubmittedConfidence(false);
    setConfidenceById(Object.fromEntries(questions.map(q => [q.id, q.last_confidence])));
    setShowFurtherLearning(false);
    setSentTypedAnswer(false);
    setLocalAnsweredIds(new Set());
    setIsAnswerVisible(false);
    setSimilarity(null);
    setValidityResult(null);
    setCheckingValidity(false);
    setFetchingYoutube(false);
    setShowValidityNote(false);
    setFlagOpen(false);
    setFlagText('');
    setFlagSubmitting(false);
    setFlagDone(false);
    setFlagError(null);
    setAnswerSaving(false);
    setAnswerError(null);
    setConfidenceSaving(false);
    setConfidenceError(null);
    setAdminError(null);
  }, [questions]); // eslint-disable-line react-hooks/exhaustive-deps

  // Another topic or domain takes the card away, and the typed answer's score with it. A
  // reload of the same topic's list does not.
  useEffect(() => {
    questionLoadRef.current += 1;
    topicRef.current = selectedTopic;
    setRandomQuestion(null);
    setSimilarity(null);
    setNextNotLoaded(false);
    prefetchRef.current = null;
  }, [selectedDomain, selectedTopic]);

  useEffect(() => {
    const pressed = refocusRef.current;
    if (!confidenceError || !pressed) return;
    // Disabling a button takes focus off it. Leave focus alone if the learner has put it elsewhere.
    if (document.activeElement === document.body) pressed.focus();
  }, [confidenceError]);

  if (!currentQuestion) {
    if (questionsLoading || loadingNext) {
      return (
        <div className="study-empty">
          <span className="study-empty-icon">⏳</span>
          <p className="study-empty-text">Loading questions…</p>
        </div>
      );
    }
    // Generate is for a topic that has run out, which is not known here, so it is not offered.
    if (nextNotLoaded || loadFailed) {
      return (
        <div className="study-empty">
          <span className="study-empty-icon">⚠️</span>
          <p className="study-empty-text">The next question could not be loaded. Reload the page to try again.</p>
        </div>
      );
    }
    return (
      <div className="study-empty">
        <span className="study-empty-icon">📚</span>
        <p className="study-empty-text">
          {isRandomMode
            ? 'No questions found.'
            : selectedTopic
              ? 'No questions yet for this topic.'
              : 'Select a domain, group, and topic to start studying'}
        </p>
        {selectedTopic && allowanceSpent && <UpgradePrompt limit={paywall.limit} />}
        {selectedTopic && !allowanceSpent && (
          <GenerateButtons
            onGenerateQuestion={onGenerateQuestion}
            generatingQuestion={generatingQuestion}
            isAdmin={isAdmin}
            generationPaused={generationPaused}
            onBatchGenerate={onBatchGenerate}
            batchGenerating={batchGenerating}
            batchProgress={batchProgress}
          />
        )}
      </div>
    );
  }

  const deleteQuestion = () => {
    if (!window.confirm('Are you sure you want to delete this question?')) return;
    authFetch(`${process.env.REACT_APP_API_URL}/api/questions/${currentQuestion.id}`, { method: 'DELETE' })
      .then((res) => res.json())
      .then((data) => alert(data.message || data.error))
      .catch((err) => { console.error('Error deleting question:', err); alert('Error deleting question.'); });
  };

  const deleteThenGenerate = async () => {
    // Replace deletes first and generates second. While generation is paused the
    // second half cannot succeed, so refuse before deleting anything. The button is
    // also hidden while paused; this guard covers a stale flag.
    if (generationPaused) {
      alert('New question generation is paused, so this question cannot be replaced right now. Nothing was deleted.');
      return;
    }
    if (!window.confirm('Are you sure you want to delete this question?')) return;
    // A new question is asked for only once the server confirms the delete. Otherwise the
    // question stays on the card and nothing is generated.
    const { id } = currentQuestion;
    setReplacingId(id);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), WRITE_TIMEOUT_MS);
    const result = await settleWrite(
      authFetch(`${process.env.REACT_APP_API_URL}/api/questions/${id}`, { method: 'DELETE', signal: controller.signal }),
      `Question ${id} was not deleted, so no new question was generated.`
    );
    clearTimeout(timeoutId);
    setReplacingId(prev => (prev === id ? null : prev));
    if (!result.ok) {
      // Each message names the question, because the card may hold another one by now. With
      // no reply the delete may still have happened, and a question that is already gone
      // cannot be deleted by trying again.
      if (result.status === null) {
        alert(`No reply arrived, so question ${id} may or may not have been deleted. No new question was generated. Reload the page to check.`);
      } else if (result.status === 404) {
        alert(`Question ${id} had already been deleted, so no new question was generated. Reload the page to see the current questions.`);
      } else {
        alert(result.message);
      }
      return;
    }
    // The question was to replace one in the topic that was left. As with a batch, a
    // generation that has not started by then does not start.
    if (topicRef.current !== selectedTopic) {
      alert(`Question ${id} was deleted. No new question was generated, because you moved to another topic.`);
      return;
    }
    onGenerateQuestion();
  };

  const fetchYoutubeLinks = async () => {
    const load = questionLoadRef.current;
    const { id } = currentQuestion;
    setFetchingYoutube(true);
    try {
      const result = await settleWrite(
        authFetch(
          `${process.env.REACT_APP_API_URL}/api/questions/${id}/fetch-youtube`,
          { method: 'POST' }
        ),
        'YouTube links were not fetched.'
      );
      const data = result.data;
      if (result.ok) {
        updateCard(id, {
          youtube_link: data.youtube_link,
          short_youtube_video: data.short_youtube_video,
        });
      }
      if (questionLoadRef.current !== load) return;
      if (!result.ok) {
        alert(result.message);
        return;
      }
      // Alert when the main video link is still missing after the fetch.
      if (!data.youtube_link) {
        alert('No YouTube video found for this question.');
      }
    } catch (err) {
      console.error('Error fetching YouTube links:', err);
      alert('Failed to fetch YouTube links.');
    } finally {
      if (questionLoadRef.current === load) setFetchingYoutube(false);
    }
  };

  const handleUpdateAnswer = async () => {
    const suggested = validityResult?.Correct_answer;
    if (!suggested) return;
    const load = questionLoadRef.current;
    const { id } = currentQuestion;
    setAdminError(null);
    try {
      const result = await settleWrite(
        authFetch(
          `${process.env.REACT_APP_API_URL}/api/admin/questions/${id}/answer`,
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ correct_answer: suggested }),
          }
        ),
        'The answer was not updated.'
      );
      if (result.ok) updateCard(id, { correct_answer: result.data.correct_answer });
      if (questionLoadRef.current !== load) return;
      if (!result.ok) {
        setAdminError(result.message);
        return;
      }
      setValidityResult(prev => ({ ...prev, _answerUpdated: true }));
    } catch (err) {
      console.error('Update answer failed:', err);
    }
  };

  const handleCheckValidity = async () => {
    const load = questionLoadRef.current;
    const { id } = currentQuestion;
    setCheckingValidity(true);
    setValidityResult(null);
    setAdminError(null);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 160000);
    try {
      const result = await settleWrite(
        authFetch(
          `${process.env.REACT_APP_API_URL}/api/admin/check-validity/${id}`,
          { method: 'POST', signal: controller.signal }
        ),
        'The validity check did not finish.'
      );
      const data = result.data;
      if (result.ok && !data.deleted) updateCard(id, { last_validated: new Date().toISOString() });
      if (questionLoadRef.current !== load) return;
      if (!result.ok) {
        setAdminError(result.message);
        return;
      }
      setValidityResult(data);
    } catch (err) {
      console.error('Validity check failed:', err);
    } finally {
      clearTimeout(timeout);
      if (questionLoadRef.current === load) setCheckingValidity(false);
    }
  };

  const handleFlag = async () => {
    if (!flagText.trim()) return;
    const load = questionLoadRef.current;
    setFlagSubmitting(true);
    setFlagError(null);
    const result = await settleWrite(
      authFetch(
        `${process.env.REACT_APP_API_URL}/api/questions/${currentQuestion.id}/flag`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: flagText.trim() }),
        }
      ),
      'Your report was not sent.'
    );
    if (questionLoadRef.current !== load) return;
    setFlagSubmitting(false);
    if (!result.ok) {
      setFlagError(result.message);
      return;
    }
    setFlagDone(true);
    setFlagOpen(false);
    setFlagText('');
  };

  // The answer is revealed only after the server has recorded it. A failed save, or one
  // with no reply within 15 seconds, leaves the question unanswered with the Submit button
  // in place, so the learner can retry.
  const sendAnswer = async () => {
    const load = questionLoadRef.current;
    const list = questionsRef.current;
    const question = currentQuestion;
    const answer = selectedAnswer;
    const isCorrect = answer === question.correct_answer;
    setAnswerSaving(true);
    setAnswerError(null);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), WRITE_TIMEOUT_MS);
    const result = await settleWrite(
      authFetch(`${process.env.REACT_APP_API_URL}/api/questions/${question.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ answer, correct_answer: question.correct_answer, is_correct: isCorrect }),
        signal: controller.signal,
      }),
      'Your answer was not saved.'
    );
    clearTimeout(timeoutId);
    // A saved wrong answer resets the question's confidence even if the learner has moved on.
    if (result.ok && !isCorrect && questionsRef.current === list) {
      setConfidenceById(prev => ({ ...prev, [question.id]: 0 }));
    }
    if (questionLoadRef.current !== load) return;
    setAnswerSaving(false);
    if (!result.ok) {
      setAnswerError(result.message);
      return;
    }
    setIsAnswerVisible(true);
    setAnsweredCorrectly(isCorrect);
    setShowFurtherLearning(true);
    setLocalAnsweredIds(prev => new Set([...prev, question.id]));
    setUserAnswerId(result.data.userAnswerId ?? null);
    triggerPrefetch();
  };

  // The confidence buttons stay disabled until the reply arrives, so a second click cannot
  // send the rating again or count it twice in the total.
  const rateConfidence = async (confidenceValue, pressed) => {
    const load = questionLoadRef.current;
    const list = questionsRef.current;
    const question = currentQuestion;
    const confidence = parseInt(confidenceValue, 10);
    refocusRef.current = document.activeElement === pressed ? pressed : null;
    setConfidenceSaving(true);
    setConfidenceError(null);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), WRITE_TIMEOUT_MS);
    const result = await settleWrite(
      authFetch(`${process.env.REACT_APP_API_URL}/api/confidence/${question.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userAnswerId, confidence }),
        signal: controller.signal,
      }),
      'Your confidence rating was not saved.'
    );
    clearTimeout(timeoutId);
    // A saved rating counts toward this list's total even if the learner has moved on.
    if (result.ok && questionsRef.current === list) {
      setConfidenceById(prev => ({ ...prev, [question.id]: confidence }));
    }
    // Whether it saved is shown only on the question it was for.
    if (questionLoadRef.current !== load) return;
    setConfidenceSaving(false);
    if (!result.ok) {
      setConfidenceError(result.message);
      return;
    }
    setSubmittedConfidence(true);
  };

  const triggerPrefetch = () => {
    prefetchRef.current = null;
    // A question fetched ahead would use up one of a limited user's questions unseen.
    if (limited) return;
    const url = isRandomMode
      ? `${process.env.REACT_APP_API_URL}/api/questions/random`
      : `${process.env.REACT_APP_API_URL}/api/questions/${selectedTopic}`;
    const load = questionLoadRef.current;
    readJson(authFetch(url))
      .then(data => {
        if (questionLoadRef.current !== load || !data?.[0]) return;
        prefetchRef.current = { question: prepareQuestion(data[0]), allQuestions: data };
      })
      // Nothing was fetched ahead, so Next Question makes its own request.
      .catch(() => {});
  };

  const loadNewQuestion = () => {
    questionLoadRef.current += 1;
    setRandomQuestion(null);
    setSelectedAnswer('');
    setIsAnswerVisible(false);
    setAnsweredCorrectly(false);
    setUserAnswerId(null);
    setSubmittedConfidence(false);
    setShowFurtherLearning(false);
    setSentTypedAnswer(false);
    setSimilarity(null);
    setValidityResult(null);
    setCheckingValidity(false);
    setFetchingYoutube(false);
    setFlagOpen(false);
    setFlagText('');
    setFlagSubmitting(false);
    setFlagDone(false);
    setFlagError(null);
    setAnswerSaving(false);
    setAnswerError(null);
    setConfidenceSaving(false);
    setConfidenceError(null);
    setAdminError(null);
    const prefetched = prefetchRef.current;
    prefetchRef.current = null;
    if (prefetched) {
      setRandomQuestion(prefetched.question);
      return;
    }
    if (limited) setLoadingNext(true);
    const load = questionLoadRef.current;
    const url = isRandomMode
      ? `${process.env.REACT_APP_API_URL}/api/questions/random`
      : `${process.env.REACT_APP_API_URL}/api/questions/${selectedTopic}`;
    authFetch(url)
      .then(async (res) => {
        const limit = await readDailyLimit(res);
        if (limit) {
          if (questionLoadRef.current === load) onLimitReached(limit);
          return;
        }
        const data = await readJson(res);
        onQuestionsRead?.();
        // The learner has moved to another topic: this list is not for the card any more.
        if (questionLoadRef.current !== load) return;
        // An empty list is not a failure: the card stays empty and the page says so.
        if (data[0]) setRandomQuestion(prepareQuestion(data[0]));
      })
      .catch((err) => {
        console.error('Error fetching questions:', err);
        if (questionLoadRef.current === load) setNextNotLoaded(true);
      })
      .finally(() => { if (questionLoadRef.current === load) setLoadingNext(false); });
  };

  // Whether the topic has nothing new for the learner. A limited user is sent one question at
  // a time, and one they have already answered today only when there is no new one to send.
  const nothingNew = questions.length > 0 && (limited
    ? answeredThisUtcDay(currentQuestion)
    : questions.every(q => new Date(q.last_answered_at) > new Date('1970-01-02') || localAnsweredIds.has(q.id)));

  const isAnsweredToday = (() => {
    if (!currentQuestion) return false;
    const lat = currentQuestion.last_answered_at;
    if (!lat) return false;
    const answered = new Date(lat);
    const today = new Date();
    return (
      answered.getFullYear() === today.getFullYear() &&
      answered.getMonth() === today.getMonth() &&
      answered.getDate() === today.getDate()
    );
  })();

  // The day's last question has been dealt with, so the way on is a plan, not Generate.
  const showUpgrade = allowanceSpent && !questionsLoading &&
    (isAnswerVisible || answeredThisUtcDay(currentQuestion));

  const totalQuestions = questions.length;
  // Over the loaded list, as "/ N" is. confidenceById can also hold a question served later.
  const totalConfidence = questions.reduce((acc, q) => acc + (confidenceById[q.id] ?? 0), 0);
  const neededConfidence = totalQuestions * 3;
  const confidencePct = neededConfidence > 0 ? Math.min((totalConfidence / neededConfidence) * 100, 100) : 0;

  const goalConfidenceTarget = goalPace ? Math.round(goalPace.timePct * neededConfidence) : null;
  const goalMetPct = goalConfidenceTarget > 0 ? Math.min((totalConfidence / goalConfidenceTarget) * 100, 100) : 0;

  let lastAnsweredAt = new Date(currentQuestion.last_answered_at);
  lastAnsweredAt = lastAnsweredAt.getFullYear() < 2000 ? 'Never' : lastAnsweredAt.toLocaleDateString();

  const missingFields = [
    !currentQuestion.explanation && 'explanation',
    !currentQuestion.youtube_link && 'youtube link',
    !currentQuestion.incorrect_explanations && 'incorrect answer explanations',
  ].filter(Boolean);

  return (
    <div>
      {/* Stats bar. Not for a limited user: their list is one question, so its totals are not
          the topic's. */}
      {!limited && <div className="study-stats-bar">
        <div className="study-stat">
          <span className="study-stat-value">{totalQuestions}</span>
          <span className="study-stat-label">Questions</span>
        </div>
        <div className="study-stat">
          <span className="study-stat-value">
            {totalConfidence}
            <span style={{ fontSize: 13, color: '#475569', fontFamily: 'Outfit,sans-serif' }}> / {neededConfidence}</span>
          </span>
          <span className="study-stat-label">Confidence</span>
          <div className="study-stat-bar">
            <div className="study-stat-bar-fill" style={{ width: `${confidencePct}%` }} />
          </div>
        </div>
        {goalConfidenceTarget !== null && (
          <div className="study-stat">
            <span className="study-stat-value">
              {totalConfidence}
              <span style={{ fontSize: 13, color: '#475569', fontFamily: 'Outfit,sans-serif' }}> / {goalConfidenceTarget}</span>
            </span>
            <span className="study-stat-label">Today's Goal</span>
            <div className="study-stat-bar">
              <div className="study-stat-bar-fill study-stat-bar-fill--goal" style={{ width: `${goalMetPct}%` }} />
            </div>
          </div>
        )}
      </div>}

      {/* Question card */}
      <div className="study-question-card">
        {isAnsweredToday && (
          <div className="study-already-answered-banner">
            <span className="study-already-answered-icon">☀</span>
            <span className="study-already-answered-text">
              You've already studied this question today — consider taking a break!
            </span>
          </div>
        )}
        <div className="study-question-meta">
          <span className="study-question-id">Q#{currentQuestion.id}</span>
          <span className="study-question-last-answered">Last answered: {lastAnsweredAt}</span>
          {isRandomMode && currentQuestion.topic_name && (
            <span className="study-question-topic-badge">
              {currentQuestion.domain_name} · {currentQuestion.topic_name}
            </span>
          )}
        </div>

        <p className="study-question-text">{currentQuestion.question_text}</p>

        {/* Free-text answer */}
        <FreeTextAnswerForm
          key={currentQuestion.id}
          correctAnswer={currentQuestion.correct_answer}
          onDone={(sim) => { setSimilarity(sim); setSentTypedAnswer(true); triggerPrefetch(); }}
          disabled={isAnswerVisible || answerSaving}
        />

        {/* Radio options */}
        {Array.isArray(currentQuestion.options) && sentTypedAnswer && (
          <div className="study-options">
            {currentQuestion.options.map((opt, idx) => {
              let cls = 'study-option';
              if (isAnswerVisible) {
                if (opt === currentQuestion.correct_answer) cls += ' correct';
                else if (opt === selectedAnswer && opt !== currentQuestion.correct_answer) cls += ' incorrect';
              } else if (selectedAnswer === opt) {
                cls += ' selected';
              }
              return (
                <label key={idx} className={cls}>
                  <input
                    className="study-option-radio"
                    type="radio"
                    name={`question-${currentQuestion.id}`}
                    value={opt}
                    checked={selectedAnswer === opt}
                    onChange={() => !isAnswerVisible && setSelectedAnswer(opt)}
                    disabled={isAnswerVisible || answerSaving}
                    data-form-type="other"
                  />
                  <span className="study-option-text">{opt}</span>
                </label>
              );
            })}
          </div>
        )}

        {/* Submit answer button */}
        {sentTypedAnswer && !isAnswerVisible && (
          <>
            <button className="study-btn-primary" disabled={!selectedAnswer || answerSaving} onClick={sendAnswer}>
              {answerSaving ? 'Saving…' : 'Submit Answer'}
            </button>
            {answerError && <p className="study-save-error" role="alert">{answerError}</p>}
          </>
        )}

        {/* Answer reveal */}
        {isAnswerVisible && (
          <div className="study-answer-reveal">
            <p className="study-answer-reveal-label">Correct Answer</p>
            <p className="study-answer-reveal-text">{currentQuestion.correct_answer}</p>
            {currentQuestion.docs_url && (
              <a className="study-answer-docs-link" href={currentQuestion.docs_url} target="_blank" rel="noopener noreferrer">
                Documentation ↗
              </a>
            )}
          </div>
        )}

        {/* Correct banner + confidence */}
        {answeredCorrectly && isAnswerVisible && (
          <div className="study-correct-banner">
            <span className="study-correct-icon">🎯</span>
            <div style={{ flex: 1 }}>
              <p className="study-correct-title">Correct!</p>
              {!submittedConfidence ? (
                <>
                  <p className="study-correct-sub">How confident were you? (Previous: {confidenceById[currentQuestion.id] ?? currentQuestion.last_confidence})</p>
                  <div className="study-confidence-btns">
                    <button className="study-confidence-btn low" onClick={(e) => rateConfidence(1, e.currentTarget)} disabled={confidenceSaving}>Low</button>
                    <button className="study-confidence-btn medium" onClick={(e) => rateConfidence(2, e.currentTarget)} disabled={confidenceSaving}>Medium</button>
                    <button className="study-confidence-btn high" onClick={(e) => rateConfidence(3, e.currentTarget)} disabled={confidenceSaving}>High</button>
                  </div>
                  {confidenceError && <p className="study-save-error" role="alert">{confidenceError}</p>}
                </>
              ) : (
                <p className="study-confidence-recorded">Confidence recorded ✓</p>
              )}
            </div>
          </div>
        )}

        {/* Explanations */}
        {isAnswerVisible && currentQuestion.explanation && (
          <div className="study-explanation">
            <p className="study-explanation-title">Explanation</p>
            <p className="study-explanation-text">{stripMarkdownLinks(currentQuestion.explanation)}</p>

            {currentQuestion.example && (
              <>
                <p className="study-explanation-title" style={{ marginTop: 16 }}>Example</p>
                <div className="further-example">
                  <p>{currentQuestion.example}</p>
                </div>
              </>
            )}

            {Array.isArray(currentQuestion.incorrect_explanations) && currentQuestion.incorrect_explanations.length > 0 && (
              <>
                <p className="study-explanation-title" style={{ marginTop: 16 }}>Why the other answers are wrong</p>
                {currentQuestion.incorrect_explanations.map((exp, idx) => (
                  <div key={idx} className="study-incorrect-item">
                    <p>{stripMarkdownLinks(exp)}</p>
                  </div>
                ))}
              </>
            )}

            {Array.isArray(currentQuestion.key_terms) && currentQuestion.key_terms.length > 0 && (
              <div className="study-key-terms">
                <p className="study-explanation-title" style={{ marginTop: 16 }}>Key Terms</p>
                {currentQuestion.key_terms.map((kt, idx) => (
                  <div key={idx} className="study-key-term-item">
                    <span className="study-key-term-name">{kt.term}</span>
                    <span className="study-key-term-def">{kt.definition}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Action row */}
        {isAnswerVisible && (
          <div className="study-action-row">
            <button className="study-btn-next" onClick={loadNewQuestion}>Next Question →</button>
          </div>
        )}

        {/* Quality warning */}
        {isAnswerVisible && missingFields.length > 0 && (
          <div className="study-quality-warning">
            <div>
              <p className="study-quality-warning-text">
                <strong>Missing: </strong>{missingFields.join(', ')}
              </p>
              <div className="study-action-row" style={{ marginTop: 10 }}>
                {isAdmin && (
                  <button className="study-btn-danger" onClick={deleteQuestion}>Delete</button>
                )}
                {isAdmin && !generationPaused && (
                  <button className="study-btn-danger" onClick={deleteThenGenerate} disabled={generatingQuestion || replacingId === currentQuestion.id}>
                    {generatingQuestion || replacingId === currentQuestion.id ? 'Working…' : 'Replace'}
                  </button>
                )}
                {!currentQuestion.youtube_link && (
                  <button className="study-btn-sm" onClick={fetchYoutubeLinks} disabled={fetchingYoutube}>
                    {fetchingYoutube ? 'Fetching…' : 'Fetch YouTube'}
                  </button>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Admin: ad-hoc validity check */}
        {isAdmin && (
          <div className="study-validity-check">
            <div className="study-validity-header">
              <button className="study-btn-sm" onClick={handleCheckValidity} disabled={checkingValidity}>
                {checkingValidity ? 'Checking…' : '⟳ Check Validity'}
              </button>
              <button className="study-btn-danger study-btn-danger--sm" onClick={deleteQuestion}>
                Delete
              </button>
              <span className="study-validity-note">
                Last validated: {currentQuestion.last_validated
                  ? new Date(currentQuestion.last_validated).toLocaleDateString()
                  : 'Never'}
              </span>
              {currentQuestion.last_validity_note && !validityResult && (
                <button className="study-btn-sm" onClick={() => setShowValidityNote(v => !v)}>
                  {showValidityNote ? 'Hide note' : 'AI note'}
                </button>
              )}
            </div>
            {showValidityNote && currentQuestion.last_validity_note && !validityResult && (
              <p className="study-validity-explanation">{currentQuestion.last_validity_note}</p>
            )}
            {checkingValidity && (
              <p className="study-validity-note">Running web search + AI — may take up to 2 min</p>
            )}
            {adminError && <p className="study-save-error" role="alert">{adminError}</p>}
            {validityResult && !checkingValidity && (
              <div className={`study-validity-result${validityResult.deleted ? ' study-validity-result--fail' : ' study-validity-result--pass'}`}>
                <p className="study-validity-score">
                  {validityResult.deleted ? '✗ Failed' : '✓ Passed'} &mdash; Answer validity: {validityResult.Answer_validity}/100
                </p>
                <p className="study-validity-explanation">{validityResult.Explanation}</p>
                {validityResult.Correct_answer && (
                  <div className="study-validity-answer-row">
                    <p className="study-validity-suggested-label">AI suggested answer:</p>
                    <p className="study-validity-suggested-text">{validityResult.Correct_answer}</p>
                    {!validityResult.deleted && (
                      validityResult._answerUpdated
                        ? <p className="study-validity-updated">Answer updated ✓</p>
                        : validityResult.Correct_answer !== currentQuestion.correct_answer && (
                          <button className="study-btn-sm" onClick={handleUpdateAnswer}>Apply Answer</button>
                        )
                    )}
                  </div>
                )}
                {validityResult.deleted && (
                  <p className="study-validity-deleted">Question deleted and logged to feedback.</p>
                )}
              </div>
            )}
          </div>
        )}

        {/* Flag question */}
        <div className="study-flag-section">
          {flagDone ? (
            <p className="study-flag-done">⚑ Flagged — thanks for the report.</p>
          ) : flagOpen ? (
            <div className="study-flag-form">
              <textarea
                className="study-flag-textarea"
                placeholder="Describe the issue (wrong answer, outdated content, typo…)"
                value={flagText}
                onChange={e => setFlagText(e.target.value)}
                maxLength={1000}
                rows={3}
              />
              {flagError && <p className="study-save-error" role="alert">{flagError}</p>}
              <div className="study-flag-actions">
                <button
                  className="study-btn-sm"
                  onClick={handleFlag}
                  disabled={flagSubmitting || !flagText.trim()}
                >
                  {flagSubmitting ? 'Submitting…' : 'Submit'}
                </button>
                <button
                  className="study-flag-cancel"
                  onClick={() => { setFlagOpen(false); setFlagText(''); setFlagError(null); }}
                  disabled={flagSubmitting}
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <button className="study-flag-btn" onClick={() => setFlagOpen(true)}>
              ⚑ Flag an issue
            </button>
          )}
        </div>
      </div>

      {showUpgrade && <UpgradePrompt limit={paywall.limit} />}

      {/* Generate question — only shown once the topic has nothing new */}
      {nothingNew && !isRandomMode && !allowanceSpent && (
        <GenerateButtons
          onGenerateQuestion={onGenerateQuestion}
          generatingQuestion={generatingQuestion}
          isAdmin={isAdmin}
          generationPaused={generationPaused}
          onBatchGenerate={onBatchGenerate}
          batchGenerating={batchGenerating}
          batchProgress={batchProgress}
        />
      )}
      {nothingNew && isRandomMode && !showUpgrade && (
        <div className="study-generate-area">
          <button className="study-btn-generate" onClick={loadNewQuestion}>
            Load More Questions
          </button>
        </div>
      )}

      {/* Further Learning */}
      {showFurtherLearning && (
        <FurtherLearning
          Question={currentQuestion}
          selectedTopic={isRandomMode ? String(currentQuestion.topic_id) : selectedTopic}
        />
      )}
    </div>
  );
}

export default QuestionsList;
