-- UP

-- Add kdag.input_types row for `summary_watermark_tokens`. Plan 019eb31d
-- follow-up #2 (the daveen + trudey dup-summary defect).
--
-- Why a new input type:
--   The session_token_count evaluator's match-time row necessarily had
--   `sessions.context_window_tokens > threshold_tokens` — that is the
--   trustworthy value for the snapshot's auto-summarize rearm watermark.
--   But upsertSessionSummary re-reads `sessions.context_window_tokens`
--   ~10 minutes later, after the executor finishes spawning the LLM. By
--   that time the column may have been overwritten to 0 by a stale
--   session-sync replay (a tool-only last assistant turn produces an
--   all-zero usage payload). The race produces a watermark=0 snapshot
--   that trivially clears the rearm gate on the next worker tick,
--   producing a duplicate summary in the adjacent debounce window.
--   The 8fd10a7 carry-forward fix only helps sessions whose history
--   includes at least one positive watermark — sessions whose entire
--   history is poisoned (or brand-new sessions whose first fire
--   happens during a tool-only turn) still get watermark=0.
--
--   The clean fix: capture the evaluator's match-time
--   `context_window_tokens` value as a job_input at job creation. The
--   executor's upsertSessionSummary prefers that value over re-reading
--   the mutable session row. The race window collapses to zero because
--   the value is frozen at match-time and persisted to the job's
--   immutable input.
--
-- Why not a column on kdag.jobs:
--   job_inputs is the established pattern for typed per-job state.
--   Adding a column to kdag.jobs would special-case this one job type
--   and bloat the row for every other definition.

INSERT INTO kdag.input_types (key, description)
VALUES (
  'summary_watermark_tokens',
  'Active context_window_tokens captured at session_token_count match time. '
  'Used by upsertSessionSummary as the watermark for the auto-summarize rearm '
  'predicate, in preference to re-reading sessions.context_window_tokens (which '
  'can race with session-sync replay). Stored as an integer-as-text in '
  'job_inputs.content. Plan 019eb31d follow-up.'
)
ON CONFLICT (key) DO NOTHING;

-- DOWN

-- Remove the input_type row, but only if no job_inputs reference it. If a
-- historical session_summary job carries a summary_watermark_tokens input,
-- retain the input_type row to satisfy the FK from job_inputs → input_types.
-- Matches the same pattern lou used in the 20260615160000 rehydrate-retire
-- migration.

DELETE FROM kdag.input_types
 WHERE key = 'summary_watermark_tokens'
   AND NOT EXISTS (
     SELECT 1
       FROM kdag.job_inputs ji
       JOIN kdag.input_types it ON it.id = ji.input_type_id
      WHERE it.key = 'summary_watermark_tokens'
   );
