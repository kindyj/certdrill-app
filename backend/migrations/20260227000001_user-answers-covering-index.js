/**
 * @type {import('node-pg-migrate').ColumnDefinitions | undefined}
 */
export const shorthands = undefined;

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 * @param run {() => void | undefined}
 * @returns {Promise<void> | void}
 */
export const up = (pgm) => {
    // Covering index for the study-loop CTE:
    //   WHERE user_id = $1 GROUP BY question_id
    //   with MAX(answered_at) and MAX(confidence)
    // Lets Postgres satisfy the entire CTE from the index with no heap access.
    pgm.createIndex('user_answers', ['user_id', 'question_id', 'answered_at', 'confidence'], {
        name: 'idx_user_answers_user_question_covering',
    });
};

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 * @param run {() => void | undefined}
 * @returns {Promise<void> | void}
 */
export const down = (pgm) => {
    pgm.dropIndex('user_answers', ['user_id', 'question_id', 'answered_at', 'confidence'], {
        name: 'idx_user_answers_user_question_covering',
    });
};
