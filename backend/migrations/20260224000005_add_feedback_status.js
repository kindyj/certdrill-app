'use strict';

exports.shorthands = undefined;

exports.up = (pgm) => {
    pgm.sql(`
        ALTER TABLE public.feedback
            ADD COLUMN status VARCHAR(20) NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'addressed', 'ignored'));

        CREATE INDEX idx_feedback_status ON public.feedback (status);
    `);
};

exports.down = (pgm) => {
    pgm.sql(`
        DROP INDEX IF EXISTS public.idx_feedback_status;
        ALTER TABLE public.feedback DROP COLUMN IF EXISTS status;
    `);
};
