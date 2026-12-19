'use strict';

exports.shorthands = undefined;

exports.up = (pgm) => {
    pgm.sql(`
        CREATE TABLE public.feedback (
            id         SERIAL PRIMARY KEY,
            user_id    INTEGER REFERENCES public.users(id),
            type       VARCHAR(50) NOT NULL DEFAULT 'general',
            message    TEXT NOT NULL,
            page_url   VARCHAR(500),
            created_at TIMESTAMPTZ DEFAULT NOW()
        );

        CREATE INDEX idx_feedback_user_id ON public.feedback (user_id);
        CREATE INDEX idx_feedback_created_at ON public.feedback (created_at DESC);
    `);
};

exports.down = (pgm) => {
    pgm.sql(`
        DROP INDEX IF EXISTS public.idx_feedback_created_at;
        DROP INDEX IF EXISTS public.idx_feedback_user_id;
        DROP TABLE IF EXISTS public.feedback;
    `);
};
