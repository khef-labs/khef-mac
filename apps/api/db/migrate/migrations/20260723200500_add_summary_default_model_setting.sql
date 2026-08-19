-- Migration: add summary.defaultModel setting (summary-default-model-setting).
-- Created: 2026-07-23
--
-- Default model for session-summary work, independent of the claude CLI's own
-- default. When a session_summary or consolidate-session-summaries job is
-- created/run without an explicit model AND the job's assistant is claude-code,
-- the API falls back to this value and passes it as the run's model (so it also
-- lands in job_steps.metadata.model). Blank = current behavior: the spawned CLI
-- resolves its own default (ANTHROPIC_MODEL env, then ~/.claude/settings.json).
-- Accepts an alias ('opus') or a full pinned id ('claude-fable-5[1m]') — full
-- ids are drift-proof.

-- UP
INSERT INTO settings (key, value, description, value_type) VALUES
  ('summary.defaultModel', '', 'Default model for session summary jobs when no explicit model is chosen (blank = claude CLI default). Applies to claude-code jobs only.', 'string')
ON CONFLICT (key) DO NOTHING;

-- DOWN
DELETE FROM settings WHERE key = 'summary.defaultModel';
