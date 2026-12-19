exports.up = (pgm) => {
    pgm.addColumn('topics', {
        lab_guide_viable: { type: 'boolean', notNull: true, default: true }
    });
    // Non-viable topics: CDL A/B, Remote Pilot, Private Pilot, Charter Captain,
    // Concealed Pistol, 2nd Grade Math, Star Trek trivia, 3D Printing
    pgm.sql(`UPDATE topics SET lab_guide_viable = false WHERE id IN (8, 9, 15, 20, 41, 47, 48, 49, 51)`);
};

exports.down = (pgm) => {
    pgm.dropColumn('topics', 'lab_guide_viable');
};
