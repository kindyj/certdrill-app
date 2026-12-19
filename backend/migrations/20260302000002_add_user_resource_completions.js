exports.up = (pgm) => {
  pgm.createTable('user_resource_completions', {
    id: { type: 'serial', primaryKey: true },
    user_id: { type: 'integer', notNull: true, references: 'users(id)' },
    question_id: { type: 'integer', notNull: true, references: 'questions(id)', onDelete: 'CASCADE' },
    resource_type: { type: 'varchar(20)', notNull: true },
    completed_at: { type: 'timestamptz', default: pgm.func('now()') },
  });
  pgm.addConstraint('user_resource_completions', 'urc_unique', 'UNIQUE (user_id, question_id, resource_type)');
  pgm.createIndex('user_resource_completions', ['user_id', 'question_id']);
};

exports.down = (pgm) => {
  pgm.dropTable('user_resource_completions');
};
