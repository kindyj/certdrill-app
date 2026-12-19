exports.up = (pgm) => {
  pgm.addColumn('questions', {
    blacklisted_video_ids: {
      type: 'TEXT[]',
      notNull: true,
      default: pgm.func("'{}'"),
    },
  });

  pgm.addColumn('feedback', {
    metadata: { type: 'JSONB' },
  });
};

exports.down = (pgm) => {
  pgm.dropColumn('feedback', 'metadata');
  pgm.dropColumn('questions', 'blacklisted_video_ids');
};
