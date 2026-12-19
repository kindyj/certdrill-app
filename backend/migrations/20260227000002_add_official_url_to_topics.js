export const shorthands = undefined;

export const up = (pgm) => {
    pgm.addColumn('topics', {
        official_url: { type: 'character varying', notNull: false },
    });
};

export const down = (pgm) => {
    pgm.dropColumn('topics', 'official_url');
};
