// The questions served to a free user on each UTC day.
//
// One row per user, day and question, written before the question is sent
// (functions/freeQuestionLimit.js). The number of rows for a user and a day is how much
// of that day's free limit is used, and the primary key is what makes a question served
// again the same day count once. Nothing is written while PAYWALL_ENABLED is off, or for
// a user without a limit.
//
//   - served_on is the UTC date by the database's clock.
//   - question_id has no foreign key: a row records that a question was served, so
//     deleting the question leaves the day's count as it was.
exports.up = (pgm) => {
  // The foreign key to users needs a brief lock on that table. Give up rather than queue
  // behind a long query with traffic waiting.
  pgm.sql("SET LOCAL lock_timeout = '5s'");

  pgm.createTable('daily_question_serves', {
    user_id:     { type: 'integer', notNull: true, references: 'users(id)', onDelete: 'CASCADE' },
    served_on:   { type: 'date', notNull: true },
    question_id: { type: 'integer', notNull: true },
  }, {
    // Also the index the day's count reads: its first two columns are the lookup.
    constraints: { primaryKey: ['user_id', 'served_on', 'question_id'] },
  });
};

exports.down = (pgm) => {
  pgm.dropTable('daily_question_serves');
};
