-- Migration: Drop the redundant db_id column from session_search_details.
-- Created: 2026-09-05

-- UP

-- Before the id-domain consolidation, session_search_details exposed two identifiers:
-- db_id (the sessions surrogate primary key) and session_id (the file UUID from the JSONL
-- filename). They were genuinely different values, and consumers had to know which one a
-- given API or link expected.
--
-- The consolidation dropped the surrogate key and made the file UUID the primary key, so the
-- view has since been selecting the SAME column twice under two names:
--
--     SELECT s.id AS db_id, s.id AS session_id, ...
--
-- Measured on dev before writing this: 2429 rows, db_id identical to session_id in all 2429,
-- zero differing. Per plan rev 8 the redundant name is retired rather than kept as a
-- compatibility alias -- keeping it would preserve exactly the two-identifier confusion the
-- consolidation exists to remove.
--
-- CREATE OR REPLACE VIEW cannot drop a column, so the view is dropped and recreated. Nothing
-- depends on it (verified: no dependent views, no foreign keys -- a view cannot carry one).

BEGIN;

DROP VIEW IF EXISTS public.session_search_details;

CREATE VIEW public.session_search_details AS
  SELECT s.id AS session_id,
         s.nickname,
         s.name AS session_name,
         s.summary,
         s.status,
         s.started_at,
         s.model,
         a.handle AS assistant_handle,
         p.id AS project_id,
         p.handle AS project_handle,
         p.display_name AS project_name
    FROM public.sessions s
    JOIN public.assistants a ON a.id = s.assistant_id
    LEFT JOIN public.projects p ON p.id = s.project_id;

-- (a) db_id is gone and session_id survives.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = 'public'
                AND table_name = 'session_search_details' AND column_name = 'db_id') THEN
    RAISE EXCEPTION 'session_search_details still exposes db_id';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public'
                    AND table_name = 'session_search_details' AND column_name = 'session_id') THEN
    RAISE EXCEPTION 'session_search_details lost session_id';
  END IF;
END $$;

-- (b) The view still returns a row per session -- the recreate dropped a column, not rows.
DO $$
DECLARE view_rows BIGINT; base_rows BIGINT;
BEGIN
  SELECT count(*) INTO view_rows FROM public.session_search_details;
  SELECT count(*) INTO base_rows FROM public.sessions;
  IF view_rows <> base_rows THEN
    RAISE EXCEPTION 'session_search_details returns % rows for % sessions', view_rows, base_rows;
  END IF;
END $$;

COMMIT;

-- DOWN

BEGIN;

DROP VIEW IF EXISTS public.session_search_details;

CREATE VIEW public.session_search_details AS
  SELECT s.id AS db_id,
         s.id AS session_id,
         s.nickname,
         s.name AS session_name,
         s.summary,
         s.status,
         s.started_at,
         s.model,
         a.handle AS assistant_handle,
         p.id AS project_id,
         p.handle AS project_handle,
         p.display_name AS project_name
    FROM public.sessions s
    JOIN public.assistants a ON a.id = s.assistant_id
    LEFT JOIN public.projects p ON p.id = s.project_id;

COMMIT;
