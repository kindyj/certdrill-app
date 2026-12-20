// Subtopics: subject matter that more than one topic covers.
//
// A question may carry one subtopic, and a topic is linked to the subtopics it
// covers. A question WITH a subtopic is served by every topic linked to that
// subtopic; a question WITHOUT one is served by its own topic, as before.
// `questions.topic_id` stays: it records where the question was generated and
// serves every untagged question.
//
// `topic_questions` is the single definition of "the questions a topic serves".
// Readers that list or count a topic's questions join it instead of matching
// `questions.topic_id` themselves.
//
//   - It returns soft-deleted questions too, with their `deleted_at`, because
//     readers disagree on purpose: the study loop and the bank counts exclude
//     them, the profile history keeps them.
//   - A link belonging to a soft-deleted topic serves nothing. (A soft-deleted
//     topic still appears with its own untagged questions, as it always has.)
//   - `topic_subtopics.max_questions` caps how many LIVE questions one link
//     serves, lowest question id first. NULL means no cap. Soft-deleted
//     questions are never counted against the cap and are always returned.
//   - A tagged question whose subtopic no live topic is linked to is served
//     nowhere.
//
// With no question tagged, the view returns exactly (topic_id, id) of every
// question, so every reader behaves as it did.
//
// A subtopic that still has questions cannot be deleted: their tags would
// vanish and each would silently fall back to its own topic.
exports.up = (pgm) => {
  // The column and its foreign keys need brief exclusive locks on `questions` and
  // `topics`. Give up rather than queue behind a long query with traffic waiting.
  pgm.sql("SET LOCAL lock_timeout = '5s'");

  pgm.createTable('subtopics', {
    id:          'id',
    name:        { type: 'varchar', notNull: true },
    description: { type: 'text', notNull: true, default: '' },
    created_at:  { type: 'timestamptz', notNull: true, default: pgm.func('NOW()') },
  });

  // One subtopic per name, whatever its capitalisation.
  pgm.sql('CREATE UNIQUE INDEX subtopics_name_lower_key ON subtopics (lower(name))');

  pgm.createTable('topic_subtopics', {
    topic_id:      { type: 'integer', notNull: true, references: 'topics(id)', onDelete: 'CASCADE' },
    subtopic_id:   { type: 'integer', notNull: true, references: 'subtopics(id)', onDelete: 'CASCADE' },
    max_questions: { type: 'integer', check: 'max_questions > 0' },
  }, {
    constraints: { primaryKey: ['topic_id', 'subtopic_id'] },
  });
  pgm.createIndex('topic_subtopics', 'subtopic_id');

  pgm.addColumn('questions', {
    subtopic_id: { type: 'integer', references: 'subtopics(id)', onDelete: 'RESTRICT' },
  });
  pgm.createIndex('questions', 'subtopic_id');

  pgm.sql(`
    CREATE VIEW topic_questions AS
    SELECT q.topic_id,
           q.id        AS question_id,
           q.deleted_at,
           q.topic_id  AS origin_topic_id
    FROM questions q
    WHERE q.subtopic_id IS NULL
    UNION ALL
    SELECT linked.topic_id, linked.question_id, linked.deleted_at, linked.origin_topic_id
    FROM (
      SELECT ts.topic_id,
             q.id        AS question_id,
             q.deleted_at,
             q.topic_id  AS origin_topic_id,
             ts.max_questions,
             ROW_NUMBER() OVER (
               PARTITION BY ts.topic_id, ts.subtopic_id, (q.deleted_at IS NULL)
               ORDER BY q.id
             ) AS position
      FROM questions q
      JOIN topic_subtopics ts ON ts.subtopic_id = q.subtopic_id
      JOIN topics t ON t.id = ts.topic_id AND t.deleted_at IS NULL
    ) linked
    WHERE linked.deleted_at IS NOT NULL
       OR linked.max_questions IS NULL
       OR linked.position <= linked.max_questions;
  `);
};

exports.down = (pgm) => {
  pgm.sql('DROP VIEW topic_questions');
  pgm.dropColumn('questions', 'subtopic_id');
  pgm.dropTable('topic_subtopics');
  pgm.dropTable('subtopics');
};
