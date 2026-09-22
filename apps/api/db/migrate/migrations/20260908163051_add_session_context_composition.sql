-- Migration: Add Session Context Composition
-- Created: 2026-09-08T21:30:51.841Z

-- UP
-- Context composition counters. Both count characters since the last
-- compaction boundary (a /compact continuation prompt or a Codex
-- context_compacted event), maintained by session-sync.ts alongside
-- context_window_tokens.
--   context_prose_chars       = user/assistant text + thinking + tool-call inputs
--                               (what a session summary can see)
--   context_tool_result_chars = tool results (stripped from session_chunks, so a
--                               summary never sees them)
-- Existing rows start at 0 and accrue from the next sync; a forced full
-- re-sync backfills them.
ALTER TABLE sessions
  ADD COLUMN context_prose_chars BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN context_tool_result_chars BIGINT NOT NULL DEFAULT 0;

-- DOWN
ALTER TABLE sessions
  DROP COLUMN IF EXISTS context_tool_result_chars,
  DROP COLUMN IF EXISTS context_prose_chars;
