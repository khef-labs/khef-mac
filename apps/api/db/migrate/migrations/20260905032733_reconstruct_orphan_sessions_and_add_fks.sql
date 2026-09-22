-- Migration: Reconstruct placeholder sessions for orphaned vector records, then install
--            the two foreign keys deferred by 20260904183715.
-- Created: 2026-09-05

-- UP

-- Phase 1 (20260904183715) deferred the session_embeddings and session_team_members foreign
-- keys because 55 session_embeddings rows referenced session ids with no sessions row --
-- transcripts whose sessions were deleted while their embedding records survived.
--
-- Per Roger's decision (session id consolidation plan, rev 8), the vector records
-- are PRESERVED rather than reaped: each distinct missing id becomes a real, inactive
-- placeholder sessions row keyed on that same id. Nothing in session_embeddings is deleted or
-- rewritten. With every reference resolvable, both foreign keys then install.
--
-- Three data facts that shape what follows, measured on dev before writing this:
--
--   1. 15 of the 40 missing ids appear TWICE in session_embeddings -- the same transcript
--      (byte-identical file_size and chunk_count) embedded once under a khef project path and
--      again under the legacy mem-zen/dev-mem path the project used to carry. One id must
--      produce ONE session, so the copies are collapsed with a deterministic pick. Note the
--      legacy-path copy is the NEWER of the two by embedded_at, so a most-recent tiebreak
--      would select the legacy name; project_dir ASC is used instead, which is deterministic
--      and selects the khef path for all 15.
--
--   2. mem-zen and dev-mem are the former names of the khef project family. No live session
--      carries those project_dir values, while every live session on a khef-family dir
--      resolves to the khef project -- which already spans two project_dir values
--      (-Users-roger-projects-khef and -Users-roger-projects-khef-labs-khef). The canonical
--      map below therefore folds all four legacy aliases onto the khef dir and project, so
--      placeholders are reachable from project-filtered session APIs instead of stranded on
--      dead paths with a NULL project_id. Dirs outside that family keep their own value and
--      resolve project_id by matching an existing session on the same dir (NULL when none
--      exists -- a legitimate state, e.g. -Users-roger-Media-Voice).
--
--   3. 9 of the 40 ids are agent-shaped (agent-<hex> subagent transcripts), not deleted
--      sessions. They are reconstructed on the same terms as the rest: the rows are explicitly
--      synthetic and inactive, so including them costs nothing, whereas excluding them would
--      leave 9 unresolvable references and block the session_embeddings foreign key outright.

BEGIN;

-- Guard: this migration is only correct while session_id is the sessions primary key.
-- If a later migration renames it to `id`, the INSERT below needs updating with it.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
     WHERE attrelid = 'public.sessions'::regclass
       AND attname = 'session_id' AND attnum > 0 AND NOT attisdropped
  ) THEN
    RAISE EXCEPTION 'sessions.session_id not found -- this migration predates the column rename and must be revisited';
  END IF;
END $$;

-- Lock all three tables against concurrent writes BEFORE capturing pre-state.
--
-- Without this, the pre-state capture and the assertions below run in separate READ COMMITTED
-- snapshots: a heartbeat inserting a session, a reconcile inserting an embedding row, or a
-- session delete landing between statements would make the parity assertions fail spuriously
-- -- or worse, introduce an orphan AFTER the unresolved-reference check passed, which would
-- then surface as an opaque foreign-key violation. SHARE blocks writers while still allowing
-- concurrent reads, so the API keeps serving during the seconds this takes.
LOCK TABLE sessions, session_embeddings, session_team_members IN SHARE MODE;

-- Canonical project_dir map. Applies only to the khef family, whose legacy aliases are dead
-- paths; every other dir keeps whatever value its embedding record carries.
CREATE TEMP TABLE _dir_canonical (legacy_dir TEXT PRIMARY KEY, canonical_dir TEXT NOT NULL) ON COMMIT DROP;
-- All four legacy aliases AND -khef-ui fold onto the khef dir. -khef-ui is itself dead:
-- zero real sessions carry it, and no khef-ui project exists (the UI lives inside the khef
-- monorepo at apps/ui), so mapping onto it would leave placeholders with a NULL project.
INSERT INTO _dir_canonical (legacy_dir, canonical_dir) VALUES
  ('-Users-roger-projects-mem-zen',    '-Users-roger-projects-khef'),
  ('-Users-roger-projects-mem-zen-ui', '-Users-roger-projects-khef'),
  ('-Users-roger-projects-dev-mem',    '-Users-roger-projects-khef'),
  ('-Users-roger-projects-dev-mem-ui', '-Users-roger-projects-khef'),
  ('-Users-roger-projects-khef-ui',    '-Users-roger-projects-khef');

CREATE TEMP TABLE _pre_orphans ON COMMIT DROP AS
  SELECT DISTINCT se.session_id
    FROM session_embeddings se
    LEFT JOIN sessions s ON s.session_id = se.session_id
   WHERE s.session_id IS NULL;

CREATE TEMP TABLE _pre_counts ON COMMIT DROP AS
  SELECT (SELECT count(*) FROM session_embeddings)   AS embeddings_rows,
         (SELECT count(*) FROM _pre_orphans)          AS distinct_missing,
         (SELECT count(*) FROM sessions)              AS sessions_rows;

-- One placeholder per distinct missing id.
--
-- file_path is deliberately synthetic and rooted outside any scanned transcript directory so
-- session sync cannot mistake a placeholder for a real JSONL file on disk and try to read it.
-- status 'inactive' keeps them out of the active-session registry. The name marks them in the
-- UI; sessions.summary states why the row exists.
--
-- project_id is resolved from the CANONICAL dir by majority vote among existing sessions on
-- that dir, so a placeholder lands in the same project a real session there would. NULL when
-- no session exists on the dir -- matching how live sessions on unmapped dirs already behave.
INSERT INTO sessions (session_id, assistant_id, file_path, project_dir, project_id, status, name, summary, file_size, started_at)
SELECT p.session_id,
       a.id,
       '/dev/null/khef-placeholder/' || p.session_id || '.jsonl',
       p.canonical_dir,
       (SELECT s2.project_id
          FROM sessions s2
         WHERE s2.project_dir = p.canonical_dir AND s2.project_id IS NOT NULL
         GROUP BY s2.project_id
         ORDER BY count(*) DESC, s2.project_id
         LIMIT 1),
       'inactive',
       'Reconstructed session ' || left(p.session_id, 8),
       'Placeholder row reconstructed by migration 20260905032733. The original transcript was '
         || 'deleted while its vector embedding records survived. Retained so those records keep '
         || 'a resolvable session reference; no transcript content exists for this session.',
       0,
       p.embedded_at
  FROM (
    SELECT DISTINCT ON (se.session_id)
           se.session_id,
           COALESCE(dc.canonical_dir, se.project_dir) AS canonical_dir,
           se.assistant_handle,
           se.embedded_at
      FROM session_embeddings se
      JOIN _pre_orphans o ON o.session_id = se.session_id
      LEFT JOIN _dir_canonical dc ON dc.legacy_dir = se.project_dir
     ORDER BY se.session_id, se.project_dir   -- deterministic collapse of the 15 dual-path ids
  ) p
  JOIN assistants a ON a.handle = p.assistant_handle;

-- (a) One placeholder per missing id -- no id produced two rows, none was skipped.
DO $$
DECLARE inserted BIGINT; expected BIGINT;
BEGIN
  SELECT count(*) INTO inserted
    FROM sessions s JOIN _pre_orphans o ON o.session_id = s.session_id;
  SELECT distinct_missing INTO expected FROM _pre_counts;
  IF inserted <> expected THEN
    RAISE EXCEPTION 'placeholder parity failed: % sessions rows for % distinct missing ids', inserted, expected;
  END IF;
END $$;

-- (b) Every pre-existing vector record survived. This is the decision's whole point:
--     preserve the records, do not reap them.
DO $$
DECLARE now_rows BIGINT; was_rows BIGINT;
BEGIN
  SELECT count(*) INTO now_rows FROM session_embeddings;
  SELECT embeddings_rows INTO was_rows FROM _pre_counts;
  IF now_rows <> was_rows THEN
    RAISE EXCEPTION 'session_embeddings row count changed: % -> % (this migration must not delete or rewrite vector records)', was_rows, now_rows;
  END IF;
END $$;

-- (c) sessions grew by exactly the placeholder count -- nothing else was touched.
DO $$
DECLARE grew BIGINT; expected BIGINT;
BEGIN
  SELECT (SELECT count(*) FROM sessions) - sessions_rows, distinct_missing
    INTO grew, expected FROM _pre_counts;
  IF grew <> expected THEN
    RAISE EXCEPTION 'sessions grew by % rows, expected exactly % placeholders', grew, expected;
  END IF;
END $$;

-- (d) Zero unresolved references in BOTH child tables, checked before either constraint is
--     installed. A failure here names the table rather than surfacing as an opaque FK violation.
DO $$
DECLARE unresolved BIGINT;
BEGIN
  SELECT count(*) INTO unresolved
    FROM session_embeddings se LEFT JOIN sessions s ON s.session_id = se.session_id
   WHERE s.session_id IS NULL;
  IF unresolved <> 0 THEN
    RAISE EXCEPTION 'session_embeddings still has % unresolved session references', unresolved;
  END IF;

  SELECT count(*) INTO unresolved
    FROM session_team_members stm LEFT JOIN sessions s ON s.session_id = stm.session_id
   WHERE s.session_id IS NULL;
  IF unresolved <> 0 THEN
    RAISE EXCEPTION 'session_team_members has % unresolved session references', unresolved;
  END IF;
END $$;

-- (e) No placeholder was left on a dir the canonical map should have folded away.
DO $$
DECLARE stranded BIGINT;
BEGIN
  SELECT count(*) INTO stranded
    FROM sessions s JOIN _dir_canonical dc ON dc.legacy_dir = s.project_dir
   WHERE s.file_path LIKE '/dev/null/khef-placeholder/%';
  IF stranded <> 0 THEN
    RAISE EXCEPTION '% placeholders remain on a legacy project_dir that should have been canonicalized', stranded;
  END IF;
END $$;

-- The two foreign keys Phase 1 deferred.
--
-- CASCADE on both: deleting a session should take its embedding records and team memberships
-- with it. Leaving these rows behind is precisely the condition that produced the 55 orphans
-- this migration exists to clean up, so the constraint closes the loop that created it.
ALTER TABLE session_embeddings
  ADD CONSTRAINT session_embeddings_session_id_fkey
  FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE;

ALTER TABLE session_team_members
  ADD CONSTRAINT session_team_members_session_id_fkey
  FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE;

-- (f) Both constraints exist, are foreign keys, and carry the intended delete rule.
DO $$
DECLARE n INT;
BEGIN
  SELECT count(*) INTO n FROM pg_constraint
   WHERE conname IN ('session_embeddings_session_id_fkey', 'session_team_members_session_id_fkey')
     AND contype = 'f' AND confdeltype = 'c';
  IF n <> 2 THEN
    RAISE EXCEPTION 'expected 2 CASCADE foreign keys installed, found %', n;
  END IF;
END $$;

COMMIT;

-- DOWN

BEGIN;

ALTER TABLE session_embeddings DROP CONSTRAINT IF EXISTS session_embeddings_session_id_fkey;
ALTER TABLE session_team_members DROP CONSTRAINT IF EXISTS session_team_members_session_id_fkey;

-- Remove only the placeholder rows this migration created, identified by their synthetic
-- file_path prefix. Real sessions never carry it. The vector records are left untouched,
-- which returns them to the orphaned state the UP migration found them in.
DELETE FROM sessions WHERE file_path LIKE '/dev/null/khef-placeholder/%';

COMMIT;
