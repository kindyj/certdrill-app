'use strict';

exports.shorthands = undefined;

exports.up = (pgm) => {

    // ── STEP 1: Create domains table (replaces categories) ──────────────────
    pgm.sql(`
        CREATE SEQUENCE public.domains_id_seq
            AS integer START WITH 1 INCREMENT BY 1
            NO MINVALUE NO MAXVALUE CACHE 1;

        CREATE TABLE public.domains (
            id   integer NOT NULL DEFAULT nextval('public.domains_id_seq'::regclass),
            name character varying NOT NULL
        );

        ALTER SEQUENCE public.domains_id_seq OWNED BY public.domains.id;

        ALTER TABLE ONLY public.domains
            ADD CONSTRAINT domains_pkey PRIMARY KEY (id);
        ALTER TABLE ONLY public.domains
            ADD CONSTRAINT domains_name_key UNIQUE (name);
    `);

    // ── STEP 2: Copy categories → domains (preserve IDs) ────────────────────
    pgm.sql(`
        INSERT INTO public.domains (id, name)
        SELECT id, category FROM public.categories;

        SELECT setval('public.domains_id_seq', COALESCE((SELECT MAX(id) FROM public.domains), 1));
    `);

    // ── STEP 3: Create groups table (new middle tier) ────────────────────────
    pgm.sql(`
        CREATE SEQUENCE public.groups_id_seq
            AS integer START WITH 1 INCREMENT BY 1
            NO MINVALUE NO MAXVALUE CACHE 1;

        CREATE TABLE public.groups (
            id        integer NOT NULL DEFAULT nextval('public.groups_id_seq'::regclass),
            name      character varying NOT NULL,
            domain_id integer NOT NULL
        );

        ALTER SEQUENCE public.groups_id_seq OWNED BY public.groups.id;

        ALTER TABLE ONLY public.groups
            ADD CONSTRAINT groups_pkey PRIMARY KEY (id);
        ALTER TABLE ONLY public.groups
            ADD CONSTRAINT groups_domain_id_fkey
            FOREIGN KEY (domain_id) REFERENCES public.domains(id);

        CREATE INDEX idx_groups_domain_id
            ON public.groups USING btree (domain_id);
    `);

    // ── STEP 4: Create one "General" placeholder group per domain ───────────
    pgm.sql(`
        INSERT INTO public.groups (name, domain_id)
        SELECT 'General', id FROM public.domains;

        SELECT setval('public.groups_id_seq', COALESCE((SELECT MAX(id) FROM public.groups), 1));
    `);

    // ── STEP 5: Create topics table (replaces certifications) ───────────────
    pgm.sql(`
        CREATE SEQUENCE public.topics_id_seq
            AS integer START WITH 1 INCREMENT BY 1
            NO MINVALUE NO MAXVALUE CACHE 1;

        CREATE TABLE public.topics (
            id                    integer NOT NULL DEFAULT nextval('public.topics_id_seq'::regclass),
            name                  character varying NOT NULL,
            group_id              integer NOT NULL,
            vendor                character varying NOT NULL DEFAULT '',
            upper_limit_questions integer NOT NULL DEFAULT 0,
            examnumber            character varying
        );

        ALTER SEQUENCE public.topics_id_seq OWNED BY public.topics.id;

        ALTER TABLE ONLY public.topics
            ADD CONSTRAINT topics_pkey PRIMARY KEY (id);
        ALTER TABLE ONLY public.topics
            ADD CONSTRAINT topics_name_key UNIQUE (name);
        ALTER TABLE ONLY public.topics
            ADD CONSTRAINT topics_group_id_fkey
            FOREIGN KEY (group_id) REFERENCES public.groups(id);

        CREATE INDEX idx_topics_group_id
            ON public.topics USING btree (group_id);
    `);

    // ── STEP 6: Copy certifications → topics ────────────────────────────────
    // Each cert maps to the "General" group whose domain_id = cert's category_id
    pgm.sql(`
        INSERT INTO public.topics (id, name, group_id, vendor, upper_limit_questions, examnumber)
        SELECT
            c.id,
            c.name,
            g.id AS group_id,
            COALESCE(c.vendor, ''),
            COALESCE(c.upper_limit_questions, 0),
            c.examnumber
        FROM public.certifications c
        JOIN public.groups g
          ON g.domain_id = c.category_id
         AND g.name = 'General';

        SELECT setval('public.topics_id_seq', COALESCE((SELECT MAX(id) FROM public.topics), 1));
    `);

    // ── STEP 7: Add topic_id to questions, copy data, add FK ────────────────
    pgm.sql(`
        ALTER TABLE public.questions ADD COLUMN topic_id integer;

        UPDATE public.questions SET topic_id = certification_id;

        ALTER TABLE public.questions ALTER COLUMN topic_id SET NOT NULL;

        ALTER TABLE ONLY public.questions
            ADD CONSTRAINT questions_topic_id_fkey
            FOREIGN KEY (topic_id) REFERENCES public.topics(id);

        CREATE INDEX idx_questions_topic_id
            ON public.questions USING btree (topic_id);
    `);

    // ── STEP 8: Update goals FK to reference topics instead of certifications
    pgm.sql(`
        ALTER TABLE public.goals
            DROP CONSTRAINT goals_topic_fkey;

        ALTER TABLE ONLY public.goals
            ADD CONSTRAINT goals_topic_fkey
            FOREIGN KEY (topic) REFERENCES public.topics(id);
    `);

    // ── STEP 9: Drop old certification_id column from questions ─────────────
    pgm.sql(`
        ALTER TABLE public.questions
            DROP CONSTRAINT questions_certification_id_fkey;

        DROP INDEX IF EXISTS public.idx_questions_certification_id;

        ALTER TABLE public.questions DROP COLUMN certification_id;
    `);

    // ── STEP 10: Drop subtopics (FK → certifications must go first) ─────────
    pgm.sql(`
        DROP TABLE IF EXISTS public.subtopics;
        DROP SEQUENCE IF EXISTS public.subtopics_id_seq;
    `);

    // ── STEP 11: Drop certifications and categories ──────────────────────────
    // Sequences owned by these tables are dropped automatically with the table,
    // so IF EXISTS guards against double-drop errors.
    pgm.sql(`
        DROP TABLE public.certifications;
        DROP SEQUENCE IF EXISTS public.certifications_id_seq;

        DROP TABLE public.categories;
        DROP SEQUENCE IF EXISTS public.categories_id_seq;
    `);
};

exports.down = (pgm) => {

    // ── Recreate categories from domains ────────────────────────────────────
    pgm.sql(`
        CREATE SEQUENCE public.categories_id_seq
            AS integer START WITH 1 INCREMENT BY 1
            NO MINVALUE NO MAXVALUE CACHE 1;

        CREATE TABLE public.categories (
            id integer NOT NULL DEFAULT nextval('public.categories_id_seq'::regclass),
            category character varying NOT NULL
        );

        ALTER SEQUENCE public.categories_id_seq OWNED BY public.categories.id;

        ALTER TABLE ONLY public.categories
            ADD CONSTRAINT categories_pkey PRIMARY KEY (id);
        ALTER TABLE ONLY public.categories
            ADD CONSTRAINT categories_category_key UNIQUE (category);

        INSERT INTO public.categories (id, category)
        SELECT id, name FROM public.domains;

        SELECT setval('public.categories_id_seq', COALESCE((SELECT MAX(id) FROM public.categories), 1));
    `);

    // ── Recreate certifications from topics + groups ─────────────────────────
    pgm.sql(`
        CREATE SEQUENCE public.certifications_id_seq
            AS integer START WITH 1 INCREMENT BY 1
            NO MINVALUE NO MAXVALUE CACHE 1;

        CREATE TABLE public.certifications (
            id                    integer NOT NULL DEFAULT nextval('public.certifications_id_seq'::regclass),
            name                  character varying NOT NULL,
            category_id           integer NOT NULL,
            vendor                character varying NOT NULL,
            upper_limit_questions integer NOT NULL,
            examnumber            character varying
        );

        ALTER SEQUENCE public.certifications_id_seq OWNED BY public.certifications.id;

        ALTER TABLE ONLY public.certifications
            ADD CONSTRAINT certifications_pkey PRIMARY KEY (id);
        ALTER TABLE ONLY public.certifications
            ADD CONSTRAINT certifications_name_key UNIQUE (name);
        ALTER TABLE ONLY public.certifications
            ADD CONSTRAINT certifications_category_id_fkey
            FOREIGN KEY (category_id) REFERENCES public.categories(id);

        CREATE INDEX idx_certifications_category_id
            ON public.certifications USING btree (category_id);

        INSERT INTO public.certifications (id, name, category_id, vendor, upper_limit_questions, examnumber)
        SELECT t.id, t.name, g.domain_id, t.vendor, t.upper_limit_questions, t.examnumber
        FROM public.topics t
        JOIN public.groups g ON g.id = t.group_id;

        SELECT setval('public.certifications_id_seq', COALESCE((SELECT MAX(id) FROM public.certifications), 1));
    `);

    // ── Recreate subtopics (empty — data was dropped) ────────────────────────
    pgm.sql(`
        CREATE SEQUENCE public.subtopics_id_seq
            AS integer START WITH 1 INCREMENT BY 1
            NO MINVALUE NO MAXVALUE CACHE 1;

        CREATE TABLE public.subtopics (
            id            integer NOT NULL DEFAULT nextval('public.subtopics_id_seq'::regclass),
            topic_id      integer NOT NULL,
            subtopic_name character varying NOT NULL
        );

        ALTER SEQUENCE public.subtopics_id_seq OWNED BY public.subtopics.id;

        ALTER TABLE ONLY public.subtopics
            ADD CONSTRAINT subtopics_pkey PRIMARY KEY (id);
        ALTER TABLE ONLY public.subtopics
            ADD CONSTRAINT subtopics_topic_id_fkey
            FOREIGN KEY (topic_id) REFERENCES public.certifications(id);

        CREATE INDEX idx_subtopics_topic_id
            ON public.subtopics USING btree (topic_id);
    `);

    // ── Restore questions.certification_id ───────────────────────────────────
    pgm.sql(`
        ALTER TABLE public.questions ADD COLUMN certification_id integer;

        UPDATE public.questions SET certification_id = topic_id;

        ALTER TABLE public.questions ALTER COLUMN certification_id SET NOT NULL;

        ALTER TABLE ONLY public.questions
            ADD CONSTRAINT questions_certification_id_fkey
            FOREIGN KEY (certification_id) REFERENCES public.certifications(id);

        CREATE INDEX idx_questions_certification_id
            ON public.questions USING btree (certification_id);

        ALTER TABLE public.questions
            DROP CONSTRAINT questions_topic_id_fkey;

        DROP INDEX IF EXISTS public.idx_questions_topic_id;

        ALTER TABLE public.questions DROP COLUMN topic_id;
    `);

    // ── Restore goals FK to certifications ───────────────────────────────────
    pgm.sql(`
        ALTER TABLE public.goals
            DROP CONSTRAINT goals_topic_fkey;

        ALTER TABLE ONLY public.goals
            ADD CONSTRAINT goals_topic_fkey
            FOREIGN KEY (topic) REFERENCES public.certifications(id);
    `);

    // ── Drop new tables ───────────────────────────────────────────────────────
    pgm.sql(`
        DROP TABLE public.topics;
        DROP SEQUENCE public.topics_id_seq;

        DROP TABLE public.groups;
        DROP SEQUENCE public.groups_id_seq;

        DROP TABLE public.domains;
        DROP SEQUENCE public.domains_id_seq;
    `);
};
