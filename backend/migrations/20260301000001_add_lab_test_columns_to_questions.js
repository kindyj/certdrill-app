exports.up = (pgm) => {
    pgm.addColumns('questions', {
        lab_last_tested: { type: 'timestamptz', notNull: false, default: null },
        lab_test_status: { type: 'varchar(10)',  notNull: false, default: null },
        lab_test_notes:  { type: 'text',         notNull: false, default: null },
    });
    pgm.createIndex('questions', 'lab_last_tested', {
        name: 'idx_questions_lab_last_tested',
    });
};

exports.down = (pgm) => {
    pgm.dropIndex('questions', 'lab_last_tested', { name: 'idx_questions_lab_last_tested' });
    pgm.dropColumns('questions', ['lab_last_tested', 'lab_test_status', 'lab_test_notes']);
};
