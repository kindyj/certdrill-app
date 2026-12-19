exports.up = (pgm) => {
    pgm.addColumn('topics', {
        embedding: { type: 'double precision[]', notNull: false }
    });
};

exports.down = (pgm) => {
    pgm.dropColumn('topics', 'embedding');
};
