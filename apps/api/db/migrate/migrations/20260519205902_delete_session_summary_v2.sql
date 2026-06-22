-- Migration: Delete Session Summary V2
-- Created: 2026-05-20T01:59:02.341Z

-- Removes the deprecated session-summary-v2 kdag definition and its
-- session-historian-prune prompt. v2 summarization was retired in favor of the
-- /rem-summary skill (driven by the session-historian agent), so the seeded
-- definition and prompt are no longer referenced by any code path. Deletes
-- cascade to definition steps/inputs/snapshots and prompt snapshots/associations.
-- No jobs or schedules reference the definition (verified before removal).

-- UP
DELETE FROM kdag.job_definitions WHERE key = 'session-summary-v2';
DELETE FROM prompts WHERE handle = 'session-historian-prune';

-- DOWN
-- One-way data cleanup. The seed files were removed alongside this migration,
-- so there is nothing to restore on rollback.
SELECT 1;
