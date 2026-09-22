-- Migration: Add Session Context Baseline Shared
-- Created: 2026-09-09T01:20:14.826Z

-- UP
-- The shared prefix inside the baseline: the first non-zero turn's cache-read
-- tokens. On Claude Code that is the provider's own system prompt, which every
-- session reads from cache, so it can be shown as a measured row instead of
-- sitting in the unexplained residual. Captured and reset together with
-- context_baseline_tokens; NULL means not measured.
ALTER TABLE sessions
  ADD COLUMN context_baseline_shared_tokens BIGINT NULL;

-- DOWN
ALTER TABLE sessions
  DROP COLUMN IF EXISTS context_baseline_shared_tokens;
