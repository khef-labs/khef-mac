-- Migration: Allow Editing Claude Json
-- Created: 2026-05-28T15:04:21.171Z
--
-- The 2026-01-24 migration `20260124023004_add_readonly_config_flag.sql`
-- introduced `~/.claude.json` as a readonly config (type=state) on the
-- assumption that it is purely Claude Code internal state. In practice the
-- file holds user-edited surfaces too — `mcpServers`, `hooks`, `permissions`,
-- `enabledPlugins`, `attribution`, `env` — and power users need to edit those
-- via the khef UI without dropping to a terminal.
--
-- This migration flips readonly to false on both the path template and any
-- existing configs row for `~/.claude.json`. The PATCH /api/configs/:id
-- handler still does optimistic concurrency via force-with-lease against
-- file_hash, so a stale-edit while Claude Code is writing will produce a
-- 409 conflict rather than silently overwriting Claude Code's changes.
--
-- The UI is expected to render a warning banner for `type=state` configs
-- (see shipped UI changes alongside this migration) reminding the user to
-- save while no Claude Code session is running.

-- UP

UPDATE assistant_config_paths
SET readonly = false
WHERE path_template = '~/.claude.json';

UPDATE configs c
SET readonly = false
WHERE c.path LIKE '%/.claude.json'
  AND EXISTS (
    SELECT 1 FROM assistants a
    WHERE a.handle = 'claude-code'
      AND EXISTS (
        SELECT 1 FROM assistant_configs ac
        WHERE ac.assistant_id = a.id AND ac.config_id = c.id
      )
  );

-- DOWN

UPDATE assistant_config_paths
SET readonly = true
WHERE path_template = '~/.claude.json';

UPDATE configs c
SET readonly = true
WHERE c.path LIKE '%/.claude.json'
  AND EXISTS (
    SELECT 1 FROM assistants a
    WHERE a.handle = 'claude-code'
      AND EXISTS (
        SELECT 1 FROM assistant_configs ac
        WHERE ac.assistant_id = a.id AND ac.config_id = c.id
      )
  );
