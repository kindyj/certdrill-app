'use strict';

exports.shorthands = undefined;

exports.up = (pgm) => {
    pgm.sql(`
        CREATE TABLE public.users (
            id        SERIAL PRIMARY KEY,
            azure_oid VARCHAR(36) UNIQUE NOT NULL,
            created_at TIMESTAMPTZ DEFAULT NOW()
        );
    `);
};

exports.down = (pgm) => {
    pgm.sql(`DROP TABLE IF EXISTS public.users;`);
};
