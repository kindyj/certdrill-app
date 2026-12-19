exports.up = (pgm) => {
    pgm.addColumn('questions', {
        last_validity_note: { type: 'text', notNull: false, default: null },
    });
};

exports.down = (pgm) => {
    pgm.dropColumn('questions', 'last_validity_note');
};
