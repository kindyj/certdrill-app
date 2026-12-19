// Per-user, per-question spaced-repetition schedule (issue #28).
//
// The study loop used to order purely by MAX(confidence) ("best-ever"), so a
// question you once rated High and later got WRONG never resurfaced: the wrong
// attempt leaves user_answers.confidence NULL and MAX() ignores it, pinning the
// question to the back of the queue (in "Study Everything" mode it fell outside
// the LIMIT 50 sample entirely and could never reappear). This table gives each
// (user, question) pair a real review interval and due date so the study loop
// can serve DUE questions first.
//
// A MISSING row means "never scheduled" and is treated as due-now by the study
// query's LEFT JOIN, so existing history needs no backfill DML: every question
// is due on day one and organically acquires a schedule as it is answered.
//
// next_review_at is timestamptz (compared against NOW()) so due-ness is correct
// regardless of the DB session timezone — unlike user_answers.answered_at, whose
// naive-UTC handling is issue #48.
//
// This table drives ORDERING only. Confidence DISPLAY is deliberately unchanged:
// last_confidence stays MAX(confidence) in the study CTE and in profile.js, the
// convention settled in #59 / #80 / #83.
exports.up = (pgm) => {
  pgm.createTable('user_question_srs', {
    user_id:           { type: 'integer', notNull: true, references: 'users(id)', onDelete: 'CASCADE' },
    question_id:       { type: 'integer', notNull: true, references: 'questions(id)', onDelete: 'CASCADE' },
    srs_interval_days: { type: 'integer', notNull: true, default: 0 },
    next_review_at:    { type: 'timestamptz', notNull: true, default: pgm.func('NOW()') },
    updated_at:        { type: 'timestamptz', notNull: true, default: pgm.func('NOW()') },
  }, {
    constraints: { primaryKey: ['user_id', 'question_id'] },
  });

  // Serves the study loop's "due questions first" ordering:
  //   LEFT JOIN user_question_srs s ON s.user_id = $1 AND s.question_id = q.id
  //   ORDER BY (s.next_review_at IS NULL OR s.next_review_at <= NOW()) ...
  pgm.createIndex('user_question_srs', ['user_id', 'next_review_at']);
};

exports.down = (pgm) => {
  pgm.dropTable('user_question_srs');
};
