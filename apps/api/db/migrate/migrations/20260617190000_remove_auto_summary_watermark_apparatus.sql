-- Migration: Remove auto-summary watermark/window apparatus
-- Created: 2026-06-17T19:00:00.000Z

-- The session_token_count auto-summarize trigger and its window/watermark
-- re-arm model were removed (never worked reliably; session summaries are
-- manual-only now). This erases the DB artifacts that machinery left behind:
--
--   1. Any kdag.triggers rows with condition_type = 'session_token_count'.
--      The evaluator is gone from the registry, so the worker would mark these
--      permanently unhealthy and they'd linger noisily in the UI. Deleting them
--      cascades to kdag.trigger_fires (ON DELETE CASCADE) — the auto-summary
--      setup is fully erased, not just disabled.
--   2. session_summary_snapshots.context_window_tokens_at_creation — the
--      per-snapshot "active window at fire time" watermark the evaluator read
--      to decide re-arm. No longer written or read.
--   3. The kdag.input_types row 'summary_watermark_tokens' (and any job_inputs
--      rows referencing it) — the match-time watermark the evaluator plumbed
--      into the summary job. No longer produced.
--
-- The triggers feature itself, manual summaries, snapshots, and the Summaries
-- tab are all unaffected. This migration is intentionally irreversible for the
-- deleted trigger rows (the DOWN cannot resurrect a user's specific trigger
-- config or its fire history).

-- UP
DELETE FROM kdag.triggers WHERE condition_type = 'session_token_count';

DELETE FROM kdag.job_inputs
 WHERE input_type_id IN (
   SELECT id FROM kdag.input_types WHERE key = 'summary_watermark_tokens'
 );

DELETE FROM kdag.input_types WHERE key = 'summary_watermark_tokens';

ALTER TABLE session_summary_snapshots
  DROP COLUMN IF EXISTS context_window_tokens_at_creation;

-- DOWN
ALTER TABLE session_summary_snapshots
  ADD COLUMN context_window_tokens_at_creation BIGINT;

INSERT INTO kdag.input_types (key, description, format)
VALUES (
  'summary_watermark_tokens',
  'Match-time active context window for the (removed) auto-summarize evaluator',
  'text'
)
ON CONFLICT (key) DO NOTHING;
