// Replace the plain unique constraint on topics.name with a partial unique index
// that only enforces uniqueness among non-deleted topics.
// This allows a soft-deleted topic to share a name with a live topic (needed for merge).

exports.up = (pgm) => {
    pgm.sql('ALTER TABLE topics DROP CONSTRAINT topics_name_key');
    pgm.sql('CREATE UNIQUE INDEX topics_name_active_unique ON topics (name) WHERE deleted_at IS NULL');
};

exports.down = (pgm) => {
    pgm.sql('DROP INDEX topics_name_active_unique');
    pgm.sql('ALTER TABLE topics ADD CONSTRAINT topics_name_key UNIQUE (name)');
};
