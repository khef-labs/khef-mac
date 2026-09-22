-- Migration: Rename sessions.session_id to sessions.id.
-- Created: 2026-09-05

-- UP

-- The session id consolidation plan, rev 8 (Roger-approved), separates the STORAGE name
-- from the EXTERNAL name: the canonical primary key column becomes sessions.id, while the API,
-- MCP, hook, and Redis surfaces keep speaking `session_id` via `sessions.id AS session_id` at
-- those boundaries. Phase 1 dropped the old surrogate sessions.id, so the name is free.
--
-- ALTER TABLE ... RENAME COLUMN is used rather than Phase 1's copy-and-swap. Postgres updates
-- every dependent object by OID, so the 13 incoming foreign keys, the primary key, the unique
-- constraint, the indexes, and the session_search_details view all follow the rename with no
-- replay needed. Verified on the test DB before writing this: FK defs repoint to
-- sessions(id), the PK reads PRIMARY KEY (id), and the view keeps its db_id column.
--
-- This means the failure mode that dominated Phase 1 -- silently dropped indexes and
-- constraints, because DROP COLUMN takes every dependent object with it -- does not apply
-- here. The catalog assertions below still verify it rather than assuming it.
--
-- IMPORTANT: 19 OTHER columns in this database are also named session_id or *_session_id
-- (session_chunks.session_id, session_embeddings.session_id, session_identities
-- .current_session_id, sessions.terminal_session_id, kdag.jobs.notify_live_session_id, and
-- others). NONE of them change. Only the sessions table's own primary key is renamed.

BEGIN;

LOCK TABLE sessions IN ACCESS EXCLUSIVE MODE;

-- Capture the pre-state catalog so the assertions compare against measured reality rather
-- than hardcoded counts that would drift on another database.
CREATE TEMP TABLE _pre AS
  SELECT (SELECT count(*) FROM pg_constraint WHERE confrelid = 'public.sessions'::regclass) AS incoming_fks,
         (SELECT count(*) FROM pg_constraint WHERE conrelid  = 'public.sessions'::regclass AND contype = 'f') AS outgoing_fks,
         (SELECT count(*) FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'sessions') AS indexes,
         (SELECT count(*) FROM sessions) AS rows,
         (SELECT count(*) FROM sessions WHERE status = 'active') AS active_rows;

-- Identity snapshot: nothing about a live session may change across a pure column rename.
CREATE TEMP TABLE _pre_identities AS
  SELECT session_id AS sid, nickname, terminal_session_id, pid
    FROM sessions WHERE status = 'active';

ALTER TABLE sessions RENAME COLUMN session_id TO id;

-- The unique constraint (assistant_id, session_id) predates the single-column PK and is now
-- strictly redundant: id alone is unique, so (assistant_id, id) can never catch a violation
-- the primary key would not. Its name also still speaks the old column. Dropped rather than
-- renamed -- Phase 1 flagged it for exactly this step.
ALTER TABLE sessions DROP CONSTRAINT IF EXISTS sessions_assistant_id_session_id_key;

-- (a) The column is renamed, and no column named session_id remains on sessions.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.sessions'::regclass
                  AND attname = 'id' AND attnum > 0 AND NOT attisdropped) THEN
    RAISE EXCEPTION 'sessions.id missing after rename';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.sessions'::regclass
              AND attname = 'session_id' AND attnum > 0 AND NOT attisdropped) THEN
    RAISE EXCEPTION 'sessions.session_id still present after rename';
  END IF;
END $$;

-- (b) The primary key follows the rename and still covers exactly one column.
DO $$
DECLARE def TEXT;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO def FROM pg_constraint
   WHERE conrelid = 'public.sessions'::regclass AND contype = 'p';
  IF def IS DISTINCT FROM 'PRIMARY KEY (id)' THEN
    RAISE EXCEPTION 'unexpected primary key after rename: %', COALESCE(def, '<none>');
  END IF;
END $$;

-- (c) Catalog parity in BOTH foreign-key directions. Phase 1's reviews counted only the keys
-- pointing INTO sessions and missed the two pointing OUT, so both are asserted here.
DO $$
DECLARE now_in INT; was_in INT; now_out INT; was_out INT;
BEGIN
  SELECT incoming_fks, outgoing_fks INTO was_in, was_out FROM _pre;
  SELECT count(*) INTO now_in  FROM pg_constraint WHERE confrelid = 'public.sessions'::regclass;
  SELECT count(*) INTO now_out FROM pg_constraint WHERE conrelid  = 'public.sessions'::regclass AND contype = 'f';
  IF now_in <> was_in THEN
    RAISE EXCEPTION 'incoming FK count changed: % -> %', was_in, now_in;
  END IF;
  IF now_out <> was_out THEN
    RAISE EXCEPTION 'outgoing FK count changed: % -> %', was_out, now_out;
  END IF;
END $$;

-- (d) Every incoming foreign key now references sessions(id); none still names the old column.
DO $$
DECLARE stale INT;
BEGIN
  SELECT count(*) INTO stale FROM pg_constraint
   WHERE confrelid = 'public.sessions'::regclass
     AND pg_get_constraintdef(oid) NOT LIKE '%REFERENCES sessions(id)%';
  IF stale <> 0 THEN
    RAISE EXCEPTION '% incoming FKs do not reference sessions(id)', stale;
  END IF;
END $$;

-- (e) Index count is unchanged except for the dropped redundant unique constraint.
DO $$
DECLARE now_ix INT; was_ix INT;
BEGIN
  SELECT indexes INTO was_ix FROM _pre;
  SELECT count(*) INTO now_ix FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'sessions';
  IF now_ix <> was_ix - 1 THEN
    RAISE EXCEPTION 'index count is % , expected % (pre minus the redundant unique)', now_ix, was_ix - 1;
  END IF;
END $$;

-- (f) No row lost, and every active session keeps its identity. A rename cannot move data,
-- so a failure here means something other than the rename touched the table.
DO $$
DECLARE bad BIGINT;
BEGIN
  IF (SELECT count(*) FROM sessions) <> (SELECT rows FROM _pre) THEN
    RAISE EXCEPTION 'row count changed across a column rename';
  END IF;
  SELECT count(*) INTO bad
    FROM _pre_identities p LEFT JOIN sessions s ON s.id = p.sid
   WHERE s.id IS NULL
      OR s.nickname IS DISTINCT FROM p.nickname
      OR s.terminal_session_id IS DISTINCT FROM p.terminal_session_id
      OR s.pid IS DISTINCT FROM p.pid;
  IF bad <> 0 THEN
    RAISE EXCEPTION '% active sessions lost or changed identity across the rename', bad;
  END IF;
END $$;

-- (g) The dependent view survives and still exposes db_id. Its rename to session_id belongs
-- with the legacy-alias retirement, alongside its consumers.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_name = 'session_search_details' AND column_name = 'db_id') THEN
    RAISE EXCEPTION 'session_search_details lost its db_id column';
  END IF;
END $$;

DROP TABLE _pre;
DROP TABLE _pre_identities;

COMMIT;

-- DOWN

BEGIN;

LOCK TABLE sessions IN ACCESS EXCLUSIVE MODE;

ALTER TABLE sessions RENAME COLUMN id TO session_id;

-- Restore the unique constraint the UP migration dropped.
ALTER TABLE sessions ADD CONSTRAINT sessions_assistant_id_session_id_key UNIQUE (assistant_id, session_id);

COMMIT;
