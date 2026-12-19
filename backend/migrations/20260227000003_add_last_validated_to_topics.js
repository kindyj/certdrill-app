export const shorthands = undefined;

export const up = (pgm) => {
    pgm.addColumn('topics', {
        last_validated: { type: 'timestamptz', default: null },
    });
};

export const down = (pgm) => {
    pgm.dropColumn('topics', 'last_validated');
};
