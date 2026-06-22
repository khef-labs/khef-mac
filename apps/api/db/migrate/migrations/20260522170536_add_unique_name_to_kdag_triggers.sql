-- Migration: Add a unique index on kdag.triggers(name)
-- Created: 2026-05-22
--
-- A unique name lets seed files upsert the built-in "Auto-summarize" trigger
-- idempotently (ON CONFLICT (name) DO NOTHING) without duplicating on reseed.
-- Names are already the human handle for a trigger in the UI; enforcing
-- uniqueness is a reasonable constraint.

-- UP
CREATE UNIQUE INDEX idx_kdag_triggers_name_unique ON kdag.triggers(name);

-- DOWN
DROP INDEX IF EXISTS kdag.idx_kdag_triggers_name_unique;
