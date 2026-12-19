exports.up = (pgm) => {
  pgm.createTable('video_ratings', {
    id:          { type: 'serial', primaryKey: true },
    user_id:     { type: 'integer', notNull: true, references: '"users"(id)', onDelete: 'CASCADE' },
    question_id: { type: 'integer', notNull: true, references: '"questions"(id)', onDelete: 'CASCADE' },
    video_type:  { type: 'varchar(10)', notNull: true },  // 'short' | 'top'
    vote:        { type: 'smallint', notNull: true },      // +1 | -1
    created_at:  { type: 'timestamp', default: pgm.func('NOW()') },
  });
  pgm.addConstraint('video_ratings', 'uq_video_ratings_user_question_type',
    'UNIQUE (user_id, question_id, video_type)');
};

exports.down = (pgm) => pgm.dropTable('video_ratings');
