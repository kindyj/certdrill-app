// Soft-delete support for questions (issue #61).
//
// The nightly validity cron used to HARD-delete a question and every
// user_answers row attached to it whenever gpt-5-mini scored it <= 89 —
// destroying user history (streaks, accuracy, confidence) with no undo, and
// throwing away the question text. This column lets the cron hide a question
// instead of destroying it, exactly like `topics.deleted_at`
// (20260320000002_add_deleted_at_to_topics.js).
//
// Nullable timestamptz, no default: instant DDL, no table rewrite. NULL means
// live; a timestamp means soft-deleted. Serving/counting reads guard on
// `deleted_at IS NULL`; the profile/stats reads deliberately do NOT (a
// soft-deleted question's history must keep counting — see issue #61).
exports.up = (pgm) => {
    pgm.addColumn('questions', {
        deleted_at: { type: 'timestamptz', notNull: false }
    });
};

exports.down = (pgm) => {
    pgm.dropColumn('questions', 'deleted_at');
};
