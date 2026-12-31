// Spaced-repetition scheduling for the study loop (issue #28).
//
// Two entry points, mirroring the two writes the study flow already makes:
//   - scheduleOnAnswer     — from POST /questions/:id, knows is_correct only
//   - scheduleOnConfidence — from POST /confidence/:id, knows the rating
//
// Confidence is a SEPARATE, correct-answers-only call: the Low/Medium/High
// buttons render only inside the "Correct!" banner (QuestionsList.js), so a
// wrong or unrated answer never submits a rating. The answer POST must therefore
// lay down an initial schedule that the confidence POST later refines.
//
// This module drives ORDERING only. It never touches user_answers.confidence, so
// the confidence DISPLAY (bars, pace badge, profile) is worked out from those rows
// alone, by functions/latestConfidence.js (#91).

const SRS_CAP_DAYS = 180; // a mature question recedes at most ~6 months, never forever
const UNRATED_CORRECT_DAYS = 3; // a correct-but-unrated answer is treated as Medium

// Pure: the next interval, in days, when a user RATES a correct answer.
// Low and Medium are fixed rungs. High GROWS from the previous interval (x2,
// capped) so genuinely-mastered questions recede, but a first High off a fresh
// or just-lapsed schedule (interval < 7) starts at 7 rather than doubling ~0.
function intervalForConfidence(previousIntervalDays, confidence) {
  switch (confidence) {
    case 1: return 1; // Low
    case 2: return 3; // Medium
    case 3:           // High — climb the ladder, capped
      return Math.min(previousIntervalDays >= 7 ? previousIntervalDays * 2 : 7, SRS_CAP_DAYS);
    default:          // confidence is validated to 1-3 upstream; stay safe
      return UNRATED_CORRECT_DAYS;
  }
}

// Called on every answer. A WRONG answer is an authoritative lapse: reset to
// due-now so it resurfaces first. A CORRECT answer only SEEDS a default schedule
// when none exists yet (ON CONFLICT DO NOTHING) — it must not clobber a mature
// interval before the confidence rating arrives, nor if the user navigates away
// without rating.
async function scheduleOnAnswer(pool, userId, questionId, isCorrect) {
  if (!isCorrect) {
    await pool.query(
      `INSERT INTO user_question_srs (user_id, question_id, srs_interval_days, next_review_at, updated_at)
       VALUES ($1, $2, 0, NOW(), NOW())
       ON CONFLICT (user_id, question_id)
       DO UPDATE SET srs_interval_days = 0, next_review_at = NOW(), updated_at = NOW()`,
      [userId, questionId]
    );
    return;
  }
  await pool.query(
    `INSERT INTO user_question_srs (user_id, question_id, srs_interval_days, next_review_at, updated_at)
     VALUES ($1, $2, $3::int, NOW() + make_interval(days => $3::int), NOW())
     ON CONFLICT (user_id, question_id) DO NOTHING`,
    [userId, questionId, UNRATED_CORRECT_DAYS]
  );
}

// Called when the user rates confidence (always on a correct answer). This is
// the authoritative scheduler: it reads the current interval so a repeated High
// can grow the ladder, then upserts the new schedule.
async function scheduleOnConfidence(pool, userId, questionId, confidence) {
  const prev = await pool.query(
    'SELECT srs_interval_days FROM user_question_srs WHERE user_id = $1 AND question_id = $2',
    [userId, questionId]
  );
  const previousIntervalDays = prev.rows[0] ? prev.rows[0].srs_interval_days : 0;
  const interval = intervalForConfidence(previousIntervalDays, confidence);
  await pool.query(
    `INSERT INTO user_question_srs (user_id, question_id, srs_interval_days, next_review_at, updated_at)
     VALUES ($1, $2, $3::int, NOW() + make_interval(days => $3::int), NOW())
     ON CONFLICT (user_id, question_id)
     DO UPDATE SET srs_interval_days = EXCLUDED.srs_interval_days,
                   next_review_at    = EXCLUDED.next_review_at,
                   updated_at        = NOW()`,
    [userId, questionId, interval]
  );
}

module.exports = {
  intervalForConfidence,
  scheduleOnAnswer,
  scheduleOnConfidence,
  SRS_CAP_DAYS,
  UNRATED_CORRECT_DAYS,
};
