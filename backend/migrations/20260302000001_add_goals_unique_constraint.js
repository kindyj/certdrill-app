exports.up = (pgm) => {
  // Remove duplicate goals, keeping the most recently inserted row per user+topic
  pgm.sql(`
    DELETE FROM goals
    WHERE id NOT IN (
      SELECT MAX(id) FROM goals GROUP BY user_id, topic
    )
  `);

  pgm.addConstraint('goals', 'goals_user_id_topic_unique', 'UNIQUE (user_id, topic)');
};

exports.down = (pgm) => {
  pgm.dropConstraint('goals', 'goals_user_id_topic_unique');
};
