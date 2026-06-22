-- UP

-- Adds trigger health fields.
--
-- Splits user intent (`enabled`) from system health (`is_healthy`) on
-- kdag.triggers so transient evaluator failures — connection-pool timeouts,
-- migration/code skew, etc. — no longer silently and durably erase the
-- user's "yes I want this trigger to fire" choice.
--
-- All four columns are worker-owned. processTriggers writes them on every
-- tick. The seeder's UPDATE clause already only touches
-- name/description/condition_type/job_definition_id, so adding columns
-- here doesn't change reseed semantics — the seeder leaves health fields
-- alone, which is correct (health is runtime state, not seed-owned).
--
-- The trigger PATCH route opportunistically clears the four fields back to
-- their defaults when the user changes `condition_type` or
-- `condition_config` — they've explicitly changed the predicate the
-- evaluator was choking on, so the next tick deserves a fresh shot.
--
-- Defaults backfill every existing row to "healthy with zero errors" at
-- ADD COLUMN time, so no separate UPDATE is needed.

ALTER TABLE kdag.triggers
  ADD COLUMN is_healthy              BOOLEAN     NOT NULL DEFAULT true,
  ADD COLUMN last_eval_error         TEXT,
  ADD COLUMN last_eval_error_at      TIMESTAMPTZ,
  ADD COLUMN consecutive_eval_errors INTEGER     NOT NULL DEFAULT 0;

COMMENT ON COLUMN kdag.triggers.is_healthy IS
  'Worker-owned. True when the most recent evaluator run succeeded. False '
  'when the evaluator threw or carried an unknown condition_type. The '
  'worker keeps evaluating every enabled trigger every tick, so an '
  'unhealthy trigger self-heals on the next successful evaluate. The '
  '"should this fire" check in the worker is purely WHERE enabled = true; '
  'is_healthy gates UI/observability/state, not user intent.';
COMMENT ON COLUMN kdag.triggers.last_eval_error IS
  'Worker-owned. Human-readable error from the most recent failed '
  'evaluator run. Includes the pg error code prefix (e.g. "42P01: column '
  '... does not exist") when applicable so the UI can hint at schema-skew '
  'vs transient pool errors. Truncated to 1000 chars. Cleared on success '
  'or on condition_type/config PATCH.';
COMMENT ON COLUMN kdag.triggers.last_eval_error_at IS
  'Worker-owned. Timestamp of the most recent failed evaluator run. '
  'Cleared on success or on condition_type/config PATCH.';
COMMENT ON COLUMN kdag.triggers.consecutive_eval_errors IS
  'Worker-owned. Incremented on each failed evaluator run, reset to 0 on '
  'the next successful run. Useful for "this trigger has been broken for '
  'N ticks" UI surfaces and future backoff logic.';

-- DOWN

ALTER TABLE kdag.triggers
  DROP COLUMN IF EXISTS consecutive_eval_errors,
  DROP COLUMN IF EXISTS last_eval_error_at,
  DROP COLUMN IF EXISTS last_eval_error,
  DROP COLUMN IF EXISTS is_healthy;
