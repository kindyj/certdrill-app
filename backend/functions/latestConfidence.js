// The confidence a user has in a question now: their latest rating of it, or 0 once
// they have answered it wrong since, until they rate it again.
//
// `user_answers` has one row per attempt, and a rating is stored on the attempt it was
// given for. So an attempt changes the confidence when it carries a rating, or when it
// was wrong and carries none (then it is 0). A right answer that was not rated changes
// nothing: the attempt before it still stands.
//
// Returns the SQL for that value over a group of one user's attempts at one question:
// the latest attempt that changed it, or NULL when none did. `answers` is the alias of
// the rows, which need id, answered_at, is_correct and confidence.
const latestConfidence = (answers) => `(ARRAY_AGG(
    COALESCE(${answers}.confidence, 0) ORDER BY ${answers}.answered_at DESC, ${answers}.id DESC
  ) FILTER (WHERE ${answers}.confidence IS NOT NULL OR NOT ${answers}.is_correct))[1]`;

module.exports = { latestConfidence };
