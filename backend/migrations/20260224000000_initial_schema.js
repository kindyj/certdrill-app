'use strict';

exports.shorthands = undefined;

exports.up = (pgm) => {
    // categories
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
    `);

    // certifications
    pgm.sql(`
        CREATE SEQUENCE public.certifications_id_seq
            AS integer START WITH 1 INCREMENT BY 1
            NO MINVALUE NO MAXVALUE CACHE 1;

        CREATE TABLE public.certifications (
            id integer NOT NULL DEFAULT nextval('public.certifications_id_seq'::regclass),
            name character varying NOT NULL,
            category_id integer NOT NULL,
            vendor character varying NOT NULL,
            upper_limit_questions integer NOT NULL,
            examnumber character varying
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
    `);

    // subtopics
    pgm.sql(`
        CREATE SEQUENCE public.subtopics_id_seq
            AS integer START WITH 1 INCREMENT BY 1
            NO MINVALUE NO MAXVALUE CACHE 1;

        CREATE TABLE public.subtopics (
            id integer NOT NULL DEFAULT nextval('public.subtopics_id_seq'::regclass),
            topic_id integer NOT NULL,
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

    // questions
    pgm.sql(`
        CREATE SEQUENCE public.questions_id_seq
            AS integer START WITH 1 INCREMENT BY 1
            NO MINVALUE NO MAXVALUE CACHE 1;

        CREATE TABLE public.questions (
            id integer NOT NULL DEFAULT nextval('public.questions_id_seq'::regclass),
            question_text text NOT NULL,
            options character varying NOT NULL,
            correct_answer character varying NOT NULL,
            explanation text,
            incorrect_explanations character varying,
            certification_id integer NOT NULL,
            embedding double precision[],
            importance integer,
            difficulty integer,
            youtube_keywords character varying,
            youtube_link character varying,
            short_youtube_video character varying,
            example text,
            lab_guide text,
            lastvalidated timestamp without time zone DEFAULT CURRENT_TIMESTAMP
        );

        ALTER SEQUENCE public.questions_id_seq OWNED BY public.questions.id;

        ALTER TABLE ONLY public.questions
            ADD CONSTRAINT questions_pkey PRIMARY KEY (id);
        ALTER TABLE ONLY public.questions
            ADD CONSTRAINT questions_certification_id_fkey
            FOREIGN KEY (certification_id) REFERENCES public.certifications(id);

        CREATE INDEX idx_questions_certification_id
            ON public.questions USING btree (certification_id);
        CREATE INDEX idx_questions_lastvalidated
            ON public.questions USING btree (lastvalidated);
    `);

    // user_answers
    pgm.sql(`
        CREATE SEQUENCE public.user_answers_id_seq
            AS integer START WITH 1 INCREMENT BY 1
            NO MINVALUE NO MAXVALUE CACHE 1;

        CREATE TABLE public.user_answers (
            id integer NOT NULL DEFAULT nextval('public.user_answers_id_seq'::regclass),
            user_id integer NOT NULL,
            question_id integer NOT NULL,
            selected_answer character varying NOT NULL,
            is_correct boolean NOT NULL,
            confidence integer,
            answered_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP
        );

        ALTER SEQUENCE public.user_answers_id_seq OWNED BY public.user_answers.id;

        ALTER TABLE ONLY public.user_answers
            ADD CONSTRAINT user_answers_pkey PRIMARY KEY (id);
        ALTER TABLE ONLY public.user_answers
            ADD CONSTRAINT user_answers_question_id_fkey
            FOREIGN KEY (question_id) REFERENCES public.questions(id);

        CREATE INDEX idx_user_answers_user_id
            ON public.user_answers USING btree (user_id);
        CREATE INDEX idx_user_answers_question_id
            ON public.user_answers USING btree (question_id);
        CREATE INDEX idx_user_answers_answered_at
            ON public.user_answers USING btree (answered_at);
    `);

    // goals
    pgm.sql(`
        CREATE SEQUENCE public.goals_id_seq
            AS integer START WITH 1 INCREMENT BY 1
            NO MINVALUE NO MAXVALUE CACHE 1;

        CREATE TABLE public.goals (
            id integer NOT NULL DEFAULT nextval('public.goals_id_seq'::regclass),
            user_id integer NOT NULL,
            start_date date NOT NULL,
            goal_date date NOT NULL,
            topic integer NOT NULL
        );

        ALTER SEQUENCE public.goals_id_seq OWNED BY public.goals.id;

        ALTER TABLE ONLY public.goals
            ADD CONSTRAINT goals_pkey PRIMARY KEY (id);
        ALTER TABLE ONLY public.goals
            ADD CONSTRAINT goals_topic_fkey
            FOREIGN KEY (topic) REFERENCES public.certifications(id);

        CREATE INDEX idx_goals_user_id_topic
            ON public.goals USING btree (user_id, topic);
    `);
};

exports.down = (pgm) => {
    pgm.sql(`
        DROP TABLE IF EXISTS public.goals;
        DROP TABLE IF EXISTS public.user_answers;
        DROP TABLE IF EXISTS public.questions;
        DROP TABLE IF EXISTS public.subtopics;
        DROP TABLE IF EXISTS public.certifications;
        DROP TABLE IF EXISTS public.categories;

        DROP SEQUENCE IF EXISTS public.goals_id_seq;
        DROP SEQUENCE IF EXISTS public.user_answers_id_seq;
        DROP SEQUENCE IF EXISTS public.questions_id_seq;
        DROP SEQUENCE IF EXISTS public.subtopics_id_seq;
        DROP SEQUENCE IF EXISTS public.certifications_id_seq;
        DROP SEQUENCE IF EXISTS public.categories_id_seq;
    `);
};
