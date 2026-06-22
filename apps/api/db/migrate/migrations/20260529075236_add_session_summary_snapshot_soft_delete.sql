-- Migration: Add Session Summary Snapshot Soft Delete
-- Created: 2026-05-29T12:52:36.336Z
--
-- Phase 1 of plan-session-summary-soft-delete-and-consolidate-ux:
--
-- 1. Adds session_summary_snapshots.trashed_at (TIMESTAMPTZ, NULL). Non-null
--    marks the row as soft-deleted: invisible to the Archived tab and to
--    /api/sessions/:id/summary, but still present in the DB and listable on
--    the new Deleted tab.
--
-- 2. Adds session_summary_snapshots.trashed_reason (TEXT, NULL) with CHECK
--    constraint ('consolidated' | 'user-deleted'). Indicates why the row
--    was soft-deleted; surfaces as a chip on the Deleted tab card.
--
-- 3. Adds session_summary_snapshots.consolidated_into_snapshot_id (UUID,
--    NULL). Self-FK to the consolidated snapshot that absorbed this row.
--    ON DELETE SET NULL so permanent-deleting the consolidated snapshot
--    leaves the merged-in rows recoverable (link goes away, soft-deleted
--    status remains).
--
-- 4. Three partial indexes:
--    - idx_session_summary_snapshots_active filters on trashed_at IS NULL
--      so the Archived tab read path stays fast despite the extra column.
--    - idx_session_summary_snapshots_trashed serves the Deleted tab list.
--    - idx_session_summary_snapshots_consolidated_into supports the
--      provenance lookup ("which rows were merged into this snapshot").
--
-- Replaces the previous /tmp/khef-trash/session-summaries/<sid>/<id>.md
-- filesystem trash with in-DB soft-delete. The kdag-executor function
-- trashOldSessionSnapshots will be rewritten in a follow-up commit to
-- UPDATE these new columns instead of DELETE + filesystem write.

-- UP

ALTER TABLE session_summary_snapshots
  ADD COLUMN trashed_at TIMESTAMPTZ NULL,
  ADD COLUMN trashed_reason TEXT NULL,
  ADD COLUMN consolidated_into_snapshot_id UUID NULL
    REFERENCES session_summary_snapshots(id) ON DELETE SET NULL;

ALTER TABLE session_summary_snapshots
  ADD CONSTRAINT session_summary_snapshots_trashed_reason_check
  CHECK (trashed_reason IS NULL OR trashed_reason IN ('consolidated', 'user-deleted'));

ALTER TABLE session_summary_snapshots
  ADD CONSTRAINT session_summary_snapshots_trashed_consistency_check
  CHECK ((trashed_at IS NULL AND trashed_reason IS NULL)
      OR (trashed_at IS NOT NULL AND trashed_reason IS NOT NULL));

CREATE INDEX idx_session_summary_snapshots_active
  ON session_summary_snapshots (session_id, created_at DESC)
  WHERE trashed_at IS NULL;

CREATE INDEX idx_session_summary_snapshots_trashed
  ON session_summary_snapshots (session_id, trashed_at DESC)
  WHERE trashed_at IS NOT NULL;

CREATE INDEX idx_session_summary_snapshots_consolidated_into
  ON session_summary_snapshots (consolidated_into_snapshot_id)
  WHERE consolidated_into_snapshot_id IS NOT NULL;

-- DOWN

DROP INDEX IF EXISTS idx_session_summary_snapshots_consolidated_into;
DROP INDEX IF EXISTS idx_session_summary_snapshots_trashed;
DROP INDEX IF EXISTS idx_session_summary_snapshots_active;

ALTER TABLE session_summary_snapshots
  DROP CONSTRAINT IF EXISTS session_summary_snapshots_trashed_consistency_check;

ALTER TABLE session_summary_snapshots
  DROP CONSTRAINT IF EXISTS session_summary_snapshots_trashed_reason_check;

ALTER TABLE session_summary_snapshots
  DROP COLUMN IF EXISTS consolidated_into_snapshot_id,
  DROP COLUMN IF EXISTS trashed_reason,
  DROP COLUMN IF EXISTS trashed_at;
