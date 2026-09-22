-- Migration: Fold the dead *-ui project dirs onto the khef dir for placeholder sessions.
-- Created: 2026-09-05

-- UP

-- Follow-up to 20260905032733. That migration canonicalized the legacy khef-family aliases,
-- but mapped the *-ui variants onto '-Users-roger-projects-khef-ui' -- which is itself a dead
-- path: it has zero real sessions, and no khef-ui project exists (the UI lives inside the khef
-- monorepo at apps/ui). The majority-vote project_id lookup therefore found no session to
-- resolve from and left 13 placeholders with a NULL project, which is exactly the
-- project-attribution gap the canonicalization was meant to close.
--
-- Measured on dev: all three UI dirs (-khef-ui, -mem-zen-ui, -dev-mem-ui) have zero real
-- sessions, so the entire UI-dir family is legacy. They fold onto the khef dir like their
-- non-UI siblings.
--
-- Scoped to placeholder rows only (synthetic file_path prefix). Real sessions are never
-- rewritten by this migration, and none carry these dirs anyway.

BEGIN;

LOCK TABLE sessions IN SHARE MODE;

CREATE TEMP TABLE _ui_fix ON COMMIT DROP AS
  SELECT session_id FROM sessions
   WHERE file_path LIKE '/dev/null/khef-placeholder/%'
     AND project_dir IN ('-Users-roger-projects-khef-ui',
                         '-Users-roger-projects-mem-zen-ui',
                         '-Users-roger-projects-dev-mem-ui');

UPDATE sessions s
   SET project_dir = '-Users-roger-projects-khef',
       project_id  = (SELECT s2.project_id
                        FROM sessions s2
                       WHERE s2.project_dir = '-Users-roger-projects-khef'
                         AND s2.project_id IS NOT NULL
                         AND s2.file_path NOT LIKE '/dev/null/khef-placeholder/%'
                       GROUP BY s2.project_id
                       ORDER BY count(*) DESC, s2.project_id
                       LIMIT 1),
       updated_at  = NOW()
  FROM _ui_fix f
 WHERE s.session_id = f.session_id;

-- (a) No placeholder is left on any dead UI dir.
DO $$
DECLARE stranded BIGINT;
BEGIN
  SELECT count(*) INTO stranded FROM sessions
   WHERE file_path LIKE '/dev/null/khef-placeholder/%'
     AND project_dir IN ('-Users-roger-projects-khef-ui',
                         '-Users-roger-projects-mem-zen-ui',
                         '-Users-roger-projects-dev-mem-ui');
  IF stranded <> 0 THEN
    RAISE EXCEPTION '% placeholders remain on a dead UI project_dir', stranded;
  END IF;
END $$;

-- (b) Every placeholder now resolves to a project, EXCEPT those on dirs that genuinely have
--     no project association (e.g. -Users-roger-Media-Voice, which no real session maps
--     either). Assert the khef-family ones specifically rather than demanding a blanket
--     NOT NULL that would fail on a legitimately unmapped dir.
DO $$
DECLARE unattributed BIGINT;
BEGIN
  SELECT count(*) INTO unattributed FROM sessions
   WHERE file_path LIKE '/dev/null/khef-placeholder/%'
     AND project_dir = '-Users-roger-projects-khef'
     AND project_id IS NULL;
  IF unattributed <> 0 THEN
    RAISE EXCEPTION '% khef-dir placeholders still have a NULL project_id', unattributed;
  END IF;
END $$;

COMMIT;

-- DOWN

-- Not reversible in a meaningful way: the pre-state was a NULL project_id on a dead dir, which
-- carries no information worth restoring. Re-running 20260905032733's DOWN removes the
-- placeholder rows entirely if a full undo is wanted.
SELECT 1;
