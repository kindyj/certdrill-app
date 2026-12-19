export const shorthands = undefined;

export const up = (pgm) => {
    pgm.renameColumn('questions', 'lastvalidated', 'last_validated');
};

export const down = (pgm) => {
    pgm.renameColumn('questions', 'last_validated', 'lastvalidated');
};
