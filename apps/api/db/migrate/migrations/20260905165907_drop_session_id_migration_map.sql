-- Migration: Drop session_id_migration_map — the legacy session-id grace window is closed
-- Created: 2026-09-05

-- UP

-- The map translated pre-consolidation sessions.id (the dropped DB uuid) to the file UUID
-- that replaced it, so bookmarks, notification links and MCP-returned ids minted before
-- 20260904183715 kept resolving. The redirect preHandler and the resolveSessionByIdParam
-- fallback that read it are removed in the same commit; without them the table is unread.
--
-- After this, a pre-consolidation id 404s like any unknown id. That is the intended end
-- state, and it is the reason this is a deliberate step rather than a silent cleanup.

DO $$
DECLARE
  mapped_rows BIGINT;
BEGIN
  IF to_regclass('public.session_id_migration_map') IS NULL THEN
    RAISE NOTICE 'session_id_migration_map already absent — nothing to drop';
    RETURN;
  END IF;

  SELECT count(*) INTO mapped_rows FROM session_id_migration_map;
  RAISE NOTICE 'Dropping session_id_migration_map (% legacy id mappings retired)', mapped_rows;
END $$;

DROP TABLE IF EXISTS session_id_migration_map;

-- Assertion: the table is gone and nothing still depends on it.
DO $$
BEGIN
  IF to_regclass('public.session_id_migration_map') IS NOT NULL THEN
    RAISE EXCEPTION 'session_id_migration_map still exists after DROP';
  END IF;
END $$;

-- DOWN

-- IRREVERSIBLE BY DESIGN. The map's old_id column held the pre-consolidation sessions.id,
-- a column 20260904183715 dropped. Nothing in the live schema can reproduce those values,
-- so the DOWN restores the empty shell only — enough to let an older revision of the code
-- run without erroring on a missing relation, but every lookup against it finds nothing.
--
-- To genuinely restore the mappings, reload from a pre-drop backup (db/backups/) instead.

CREATE TABLE IF NOT EXISTS session_id_migration_map (
  old_id     UUID         PRIMARY KEY,
  session_id VARCHAR(100) NOT NULL
);

COMMENT ON TABLE session_id_migration_map IS
  'Recreated empty by a rollback. The original pre-consolidation id mappings are NOT recoverable from the live schema — reload from a backup if they are needed.';
