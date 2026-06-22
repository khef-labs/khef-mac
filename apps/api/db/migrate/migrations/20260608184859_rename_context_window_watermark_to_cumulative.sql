-- UP

-- Rename the auto-summarize rearm watermark column from
-- context_window_tokens_at_creation → cumulative_tokens_at_creation and
-- force every existing row to 0.
--
-- Why the rename + force-zero:
--   The earlier plan (019e981c) recorded Claude's instantaneous
--   `context_window_tokens` as the watermark, but that number drops on
--   /compact and starts small on session resume. The rearm predicate
--   `current - watermark >= rearm_token_delta` then measured "growth in
--   active-window size since the summary," not "new content produced since
--   the summary," which trapped sessions summarized near their model's
--   max context (the next fire was unreachable).
--   This plan switches the rearm watermark to the session's monotonic
--   cumulative `total_input_tokens + total_output_tokens`. Compaction no
--   longer interferes with the rearm calc; the chip and the worker see
--   "tokens of new activity since the last summary, regardless of
--   compactions in between."
--
-- Why backfill to 0 (not to each session's current cumulative):
--   Roger's call. Forces every existing over-threshold session to
--   auto-summarize once on the next worker tick (because cumulative >> 0 +
--   rearm_token_delta is trivially true), then captures the now-current
--   cumulative as the new watermark in the post-fire upsert. From the
--   second fire onward the normal predicate cadence kicks in.
--   The alternative (backfill each session's current cumulative) would
--   silently freeze the next fire by N tokens of growth — Roger
--   explicitly wanted the post-migration tick to identify any session
--   currently over threshold.

ALTER TABLE session_summary_snapshots
  RENAME COLUMN context_window_tokens_at_creation TO cumulative_tokens_at_creation;

UPDATE session_summary_snapshots
   SET cumulative_tokens_at_creation = 0;

COMMENT ON COLUMN session_summary_snapshots.cumulative_tokens_at_creation IS
  'sessions.total_input_tokens + sessions.total_output_tokens at the moment '
  'this snapshot was created (cache tokens excluded). Monotonic across '
  'compactions — never resets on /compact or resume. Drives the '
  'auto-summarize rearm predicate (cumulative delta past the last summary '
  'watermark). NULL only for snapshots inserted before the column existed; '
  'evaluator treats NULL as zero so legacy rows still fire. See plan '
  '019ea876.';

-- DOWN

-- Rename the column back. The original semantic values are unrecoverable
-- (the rename + zero-backfill destroyed them), but the column is restored
-- to its old name so a rollback doesn't leave dangling code references.

ALTER TABLE session_summary_snapshots
  RENAME COLUMN cumulative_tokens_at_creation TO context_window_tokens_at_creation;
