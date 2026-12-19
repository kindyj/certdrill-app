'use strict';
exports.shorthands = undefined;

exports.up = (pgm) => {
    pgm.sql(`
        CREATE TABLE public.ai_usage (
            id        SERIAL PRIMARY KEY,
            user_id   INTEGER NOT NULL REFERENCES public.users(id),
            endpoint  VARCHAR(50) NOT NULL,
            created_at TIMESTAMPTZ DEFAULT NOW()
        );
        CREATE INDEX idx_ai_usage_lookup
            ON public.ai_usage (user_id, endpoint, created_at);
    `);
};

exports.down = (pgm) => {
    pgm.sql(`DROP TABLE IF EXISTS public.ai_usage;`);
};
