-- Migration: Rename kdag.jobs.notify_live_session_id to notify_session_id
-- Created: 2026-09-06

-- UP

-- The column has held a session id since it was added; "live" distinguished it from
-- nothing, and after the id-domain consolidation the longer name only invites the
-- question of which identifier it stores. RENAME COLUMN propagates by OID, so the
-- partial index follows automatically — but it keeps its old name, so rename it too.

ALTER TABLE kdag.jobs RENAME COLUMN notify_live_session_id TO notify_session_id;

ALTER INDEX kdag.idx_kdag_jobs_notify_live_session_id
  RENAME TO idx_kdag_jobs_notify_session_id;

COMMENT ON COLUMN kdag.jobs.notify_session_id IS
  'Session id to deliver a live message to on job completion. NULL means the job is silent. Not always UUID-shaped: subagent transcripts use an agent-<hex> form, hence varchar.';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'kdag' AND table_name = 'jobs'
       AND column_name = 'notify_session_id'
  ) THEN
    RAISE EXCEPTION 'notify_session_id column missing after rename';
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'kdag' AND table_name = 'jobs'
       AND column_name = 'notify_live_session_id'
  ) THEN
    RAISE EXCEPTION 'notify_live_session_id still present after rename';
  END IF;

  -- The partial index must survive the rename; losing it would silently degrade
  -- every "which jobs notify this session" lookup to a seq scan.
  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
     WHERE schemaname = 'kdag' AND tablename = 'jobs'
       AND indexname = 'idx_kdag_jobs_notify_session_id'
       AND indexdef ILIKE '%notify_session_id%'
  ) THEN
    RAISE EXCEPTION 'partial index did not survive the rename';
  END IF;
END $$;

-- DOWN

ALTER INDEX kdag.idx_kdag_jobs_notify_session_id
  RENAME TO idx_kdag_jobs_notify_live_session_id;

ALTER TABLE kdag.jobs RENAME COLUMN notify_session_id TO notify_live_session_id;
