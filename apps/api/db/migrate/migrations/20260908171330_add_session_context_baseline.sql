-- Migration: Add Session Context Baseline
-- Created: 2026-09-08T22:13:30.717Z

-- UP
-- Context baseline: the first non-zero assistant usage total after the last
-- compaction boundary, i.e. the window before any work in the current cycle
-- (system prompt, CLAUDE.md chain, rules, knowledge, skills list, MCP tool
-- schemas, first message). Maintained by session-sync.ts next to
-- context_window_tokens. NULL means not measured (no sync since this landed,
-- or no assistant turn after the last boundary yet); it is never defaulted to
-- 0 so an unbackfilled session cannot read as a measured zero.
ALTER TABLE sessions
  ADD COLUMN context_baseline_tokens BIGINT NULL,
  ADD COLUMN context_baseline_at TIMESTAMPTZ NULL;

-- DOWN
ALTER TABLE sessions
  DROP COLUMN IF EXISTS context_baseline_at,
  DROP COLUMN IF EXISTS context_baseline_tokens;
