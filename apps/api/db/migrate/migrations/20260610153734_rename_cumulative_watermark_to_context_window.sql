-- UP

-- Rename the auto-summarize rearm watermark column back from
-- cumulative_tokens_at_creation → context_window_tokens_at_creation and
-- force every existing row to 0.
--
-- Why the rename + force-zero (third iteration of this column):
--   Plan 019ea876 switched the watermark to monotonic cumulative
--   (total_input_tokens + total_output_tokens). That measure dramatically
--   undercounts Claude Code's normal cache-heavy usage: a session at 778k
--   active context window can show only 111k of cumulative growth because
--   billions of cache_read tokens don't count toward total_input_tokens.
--   The chip gets stuck "gated" indefinitely while real session work
--   continues.
--   This plan reverts to the active-window measure from plan 019e981c
--   (sessions.context_window_tokens) — the same number you see in the
--   meta row — and adds a compact-aware reset rule in the session-sync
--   worker that fixes the unreachable-rearm trap which killed 019e981c.
--   When a fresh compaction lands after the current summary, the
--   session-sync worker conditionally resets the current snapshot's
--   watermark to 0, so the next fire-eligible window starts fresh after
--   /compact.
--
-- Why rename instead of reuse the existing column:
--   Old cumulative values (e.g. 6.79M tokens) sitting in a column whose
--   semantics now mean active-window would immediately recreate
--   019e981c's unreachable-rearm trap (current 800k - watermark 6.79M
--   would never be positive, so no session would ever refire). Renaming
--   plus force-zero guarantees a clean baseline and makes the column
--   name truthful again.
--
-- Why backfill to 0 (not to each session's current context window):
--   Mirrors plan 019ea876's pattern. Forces every existing
--   over-threshold session to auto-summarize once on the next worker
--   tick (current_context_window >> 0 + rearm_token_delta is trivially
--   true if the session is over threshold), which captures the
--   now-current active window as the new watermark in the post-fire
--   upsert. From the second fire onward the normal predicate cadence
--   kicks in.

ALTER TABLE session_summary_snapshots
  RENAME COLUMN cumulative_tokens_at_creation TO context_window_tokens_at_creation;

UPDATE session_summary_snapshots
   SET context_window_tokens_at_creation = 0;

COMMENT ON COLUMN session_summary_snapshots.context_window_tokens_at_creation IS
  'sessions.context_window_tokens at the moment this snapshot was created '
  '(the active context window — same number you see in the session meta '
  'row). Reset to 0 by the session-sync worker when a fresh compaction '
  'lands after this snapshot (guarded by chunk_count <= chunk_index to '
  'prevent replay clobber). Drives the auto-summarize rearm predicate '
  '(current active window minus watermark, compared against the '
  'trigger''s rearm_token_delta). NULL only for snapshots inserted before '
  'the column existed; evaluator treats NULL as zero so legacy rows still '
  'fire. See plan 019eb31d.';

-- DOWN

-- Rename the column back. The original semantic values are unrecoverable
-- (the rename + zero-backfill destroyed them), but the column is restored
-- to its old name so a rollback doesn't leave dangling code references.

ALTER TABLE session_summary_snapshots
  RENAME COLUMN context_window_tokens_at_creation TO cumulative_tokens_at_creation;
