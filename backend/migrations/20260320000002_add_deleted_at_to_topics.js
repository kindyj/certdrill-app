exports.up = (pgm) => {
    pgm.addColumn('topics', {
        deleted_at: { type: 'timestamptz', notNull: false }
    });
};

exports.down = (pgm) => {
    pgm.dropColumn('topics', 'deleted_at');
};
