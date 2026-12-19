exports.up = pgm => {
  pgm.addColumn('questions', {
    docs_url: { type: 'varchar', notNull: false }
  });
};
exports.down = pgm => {
  pgm.dropColumn('questions', 'docs_url');
};
