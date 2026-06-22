-- UP

-- Watermark column for the auto-summarize rearm predicate. Records the
-- session's `context_window_tokens` at the moment each summary snapshot is
-- created. The `session_token_count` trigger evaluator reads the current snapshot's
-- watermark and rearms when
--   current_context_window_tokens - watermark >= rearm_token_delta
-- so the rearm signal stops depending on session_compactions.chunk_index.
--
-- The column is NULL-able at the schema level so test fixtures and edge
-- cases need not populate it, but the backfill below sets it for every
-- existing row in production. Going forward, kdag-executor's
-- `upsertSessionSummary` captures the value at write time.

ALTER TABLE session_summary_snapshots
  ADD COLUMN IF NOT EXISTS context_window_tokens_at_creation BIGINT NULL;

COMMENT ON COLUMN session_summary_snapshots.context_window_tokens_at_creation IS
  'Session context_window_tokens at the moment this snapshot was created. '
  'Drives the auto-summarize rearm predicate (token-delta against the current '
  'snapshot''s watermark). NULL only for legacy rows where the value could not '
  'be backfilled; evaluator treats NULL like zero so legacy sessions still fire.';

-- Backfill every existing snapshot to the session's current
-- context_window_tokens, COALESCEd to 0 when the session row's value is NULL.
-- Idempotent: the WHERE guard skips rows that already carry a value, so re-running
-- the migration after a partial rollback is a no-op for filled rows.
UPDATE session_summary_snapshots sss
   SET context_window_tokens_at_creation = COALESCE(s.context_window_tokens, 0)
  FROM sessions s
 WHERE s.id = sss.session_id
   AND sss.context_window_tokens_at_creation IS NULL;

-- DOWN

ALTER TABLE session_summary_snapshots
  DROP COLUMN IF EXISTS context_window_tokens_at_creation;
