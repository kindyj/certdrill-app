exports.up = (pgm) => {
  pgm.createTable('question_comments', {
    id:          { type: 'serial', primaryKey: true },
    question_id: { type: 'integer', notNull: true, references: '"questions"(id)', onDelete: 'CASCADE' },
    user_id:     { type: 'integer', notNull: true, references: '"users"(id)' },
    body:        { type: 'text', notNull: true },
    created_at:  { type: 'timestamptz', default: pgm.func('NOW()') },
  });
  pgm.createIndex('question_comments', 'question_id', { name: 'idx_qc_question_id' });
  pgm.createIndex('question_comments', 'user_id',     { name: 'idx_qc_user_id' });
};

exports.down = (pgm) => {
  pgm.dropIndex('question_comments', 'question_id', { name: 'idx_qc_question_id', ifExists: true });
  pgm.dropIndex('question_comments', 'user_id',     { name: 'idx_qc_user_id', ifExists: true });
  pgm.dropTable('question_comments', { ifExists: true });
};
