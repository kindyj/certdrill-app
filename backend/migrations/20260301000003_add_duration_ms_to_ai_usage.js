exports.up = (pgm) => {
    pgm.addColumn('ai_usage', {
        duration_ms: { type: 'integer' }
    });
    // Allow NULL user_id for cron-generated rows (no user context)
    pgm.alterColumn('ai_usage', 'user_id', { notNull: false });
};

exports.down = (pgm) => {
    pgm.dropColumn('ai_usage', 'duration_ms');
    pgm.alterColumn('ai_usage', 'user_id', { notNull: true });
};
