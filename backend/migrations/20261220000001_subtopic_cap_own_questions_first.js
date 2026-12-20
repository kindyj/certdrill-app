// A subtopic link's cap serves the topic's own questions first.
//
// `topic_subtopics.max_questions` caps how many live questions of a subtopic one
// topic serves. Until now the slots went to the lowest question ids, so older
// questions generated for other topics could fill them and hide the questions
// generated for the topic itself. Now the questions generated for the topic come
// first, then the rest by lowest id.
//
// Nothing else about the view changes: an untagged question is served by its own
// topic, soft-deleted questions are outside the cap and always returned, and a
// link that belongs to a soft-deleted topic serves nothing.

const view = (capOrder) => `
    CREATE OR REPLACE VIEW topic_questions AS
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
               ORDER BY ${capOrder}
             ) AS position
      FROM questions q
      JOIN topic_subtopics ts ON ts.subtopic_id = q.subtopic_id
      JOIN topics t ON t.id = ts.topic_id AND t.deleted_at IS NULL
    ) linked
    WHERE linked.deleted_at IS NOT NULL
       OR linked.max_questions IS NULL
       OR linked.position <= linked.max_questions;
`;

exports.up = (pgm) => {
  pgm.sql("SET LOCAL lock_timeout = '5s'");
  pgm.sql(view('(q.topic_id = ts.topic_id) DESC, q.id'));
};

exports.down = (pgm) => {
  pgm.sql("SET LOCAL lock_timeout = '5s'");
  pgm.sql(view('q.id'));
};
