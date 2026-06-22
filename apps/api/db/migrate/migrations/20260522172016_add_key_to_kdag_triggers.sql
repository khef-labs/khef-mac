-- Migration: Add a stable `key` column to kdag.triggers for seed upserts
-- Created: 2026-05-22
--
-- Built-in triggers are seeded from markdown+YAML files (db/seed/triggers/*.md),
-- mirroring kdag definitions. `key` is the stable upsert identity, matching how
-- definitions key on `key`. It is nullable: triggers created ad-hoc via the UI
-- or MCP tools have no key (a Postgres unique index permits multiple NULLs), so
-- only seeded triggers carry one. This replaces the earlier name-uniqueness used
-- for seed idempotency, so `name` becomes free-text again.

-- UP
ALTER TABLE kdag.triggers ADD COLUMN key VARCHAR(100);
DROP INDEX IF EXISTS kdag.idx_kdag_triggers_name_unique;
CREATE UNIQUE INDEX idx_kdag_triggers_key_unique ON kdag.triggers(key) WHERE key IS NOT NULL;

-- DOWN
DROP INDEX IF EXISTS kdag.idx_kdag_triggers_key_unique;
CREATE UNIQUE INDEX idx_kdag_triggers_name_unique ON kdag.triggers(name);
ALTER TABLE kdag.triggers DROP COLUMN IF EXISTS key;
