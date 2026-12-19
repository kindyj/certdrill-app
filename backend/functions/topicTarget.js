// The single definition of a topic's question-bank target.
//
// `topics.expected_exam_questions` is how many questions the REAL certification
// exam asks on this topic. The bank always targets 2x that, so a student sees
// twice the coverage they'll be examined on.
//
// A topic with no exam (a tool, hobby, or license) is stored as 50, NOT 0 —
// see prompts/NewTopicPrompt.txt ("or 50 if not applicable") and
// routes/newTopic.js. So a no-exam topic targets a bank of 100.
//
// 0 is a legacy sentinel. It was the original "no exam" marker, and it was
// abandoned on purpose (commit d34e62f, 2026-03-01) precisely because it
// silently excluded those topics from generation. It still reaches the column —
// it is NOT NULL DEFAULT 0, and a blank admin field writes 0 — so every reader
// must treat it as the same "no exam" case: an expectation of 50, i.e. a target
// of 100.
//
// 0 has NEVER meant "skip/mute this topic", and there is no mute feature in this
// product. Do not add `WHERE expected_exam_questions > 0` to reintroduce one; it
// is also arithmetically redundant, since at eeq=0 the deficit (0*2 - COUNT) is
// already <= 0 and fails any `HAVING deficit > 0`.
//
// Every query that needs the target MUST use these constants rather than
// open-coding the arithmetic. Four call sites had drifted apart into three
// different behaviours (issue #71) — that drift is what this module exists to
// prevent, and topicTarget.test.js enforces it.

/** Expected exam-question count assumed for a topic that has no exam. */
const DEFAULT_EXPECTED_EXAM_QUESTIONS = 50;

/** Questions banked per expected exam question. */
const BANK_MULTIPLIER = 2;

/**
 * SQL for a topic's bank target. Assumes the `topics` table is aliased `t`.
 * Yields 100 for eeq = 0 (no exam) and 2 x eeq otherwise.
 */
const TOPIC_TARGET_SQL =
    `COALESCE(NULLIF(t.expected_exam_questions, 0), ${DEFAULT_EXPECTED_EXAM_QUESTIONS}) * ${BANK_MULTIPLIER}`;

/**
 * SQL that joins a topic to the live questions it serves, aliased `q`. Assumes
 * `topics` is `t`. It goes through the `topic_questions` view, so a question
 * shared through a subtopic counts for every topic that serves it. LEFT JOIN with
 * the soft-delete guard in the ON clause, so a topic with no live questions still
 * appears (and refills).
 */
const TOPIC_LIVE_QUESTIONS_JOIN_SQL =
    'LEFT JOIN topic_questions q ON q.topic_id = t.id AND q.deleted_at IS NULL';

/** SQL for how many live questions a topic serves. Needs TOPIC_LIVE_QUESTIONS_JOIN_SQL. */
const TOPIC_LIVE_QUESTION_COUNT_SQL = 'COUNT(q.question_id)::int';

/** SQL for a topic's outstanding deficit. Needs TOPIC_LIVE_QUESTIONS_JOIN_SQL. */
const TOPIC_DEFICIT_SQL = `${TOPIC_TARGET_SQL} - ${TOPIC_LIVE_QUESTION_COUNT_SQL}`;

/** JS mirror of TOPIC_TARGET_SQL, so the semantics can be asserted without a database. */
function topicTarget(expectedExamQuestions) {
    const expected = expectedExamQuestions || DEFAULT_EXPECTED_EXAM_QUESTIONS;
    return expected * BANK_MULTIPLIER;
}

module.exports = {
    DEFAULT_EXPECTED_EXAM_QUESTIONS,
    BANK_MULTIPLIER,
    TOPIC_TARGET_SQL,
    TOPIC_DEFICIT_SQL,
    TOPIC_LIVE_QUESTIONS_JOIN_SQL,
    TOPIC_LIVE_QUESTION_COUNT_SQL,
    topicTarget,
};
