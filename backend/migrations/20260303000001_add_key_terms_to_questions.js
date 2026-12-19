exports.up = (pgm) => {
  pgm.addColumn('questions', {
    key_terms: { type: 'jsonb', default: null },
  });
};
exports.down = (pgm) => {
  pgm.dropColumn('questions', 'key_terms');
};
