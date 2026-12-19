export const shorthands = undefined;

export const up = (pgm) => {
  pgm.addColumn('questions', {
    linkedin_posted_at: { type: 'timestamptz', notNull: false, default: null },
  });
};

export const down = (pgm) => {
  pgm.dropColumn('questions', 'linkedin_posted_at');
};
