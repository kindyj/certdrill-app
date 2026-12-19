exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE public.topics
      ADD COLUMN created_at TIMESTAMPTZ NOT NULL DEFAULT now();
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    ALTER TABLE public.topics DROP COLUMN created_at;
  `);
};
