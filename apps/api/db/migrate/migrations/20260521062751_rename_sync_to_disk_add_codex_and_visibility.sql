-- Migration: Rename sync_to_disk to sync_to_claude, add sync_to_codex and visibility metadata
-- Created: 2026-05-21T11:27:51.080Z
--
-- Splits Claude/Codex disk-sync controls into symmetric flags and adds a public/private
-- visibility label (GitHub-repo style) that gates whether a seed is carved into the
-- khef-mac publish. memory_metadata rows reference metadata_id (FK), so renaming the
-- existing field preserves every value automatically.

-- UP

-- 1. Rename the existing sync_to_disk field to sync_to_claude (values preserved via FK).
UPDATE metadata
SET field = 'sync_to_claude',
    description = 'When false, exclude this memory from Claude disk sync (CLAUDE.md / KF-RULES.md / KF-PROJECT-KNOWLEDGE.md auto-import). Content remains searchable.'
WHERE entity_type = 'memory' AND field = 'sync_to_disk';

-- 2. Register the Codex sibling flag (opt-in, default false).
INSERT INTO metadata (entity_type, field, description, value_type, default_value)
VALUES (
  'memory',
  'sync_to_codex',
  'When true, inline this memory into the Codex AGENTS.md auto-generated block on sync.',
  'boolean',
  'false'
)
ON CONFLICT (entity_type, field) DO NOTHING;

-- 3. Register the public/private visibility label (default private — safe by default).
INSERT INTO metadata (entity_type, field, description, value_type, default_value)
VALUES (
  'memory',
  'visibility',
  'private (default) = personal-only; not carved into the khef-mac publish. public = explicitly safe to ship to shared/public repos (e.g. khef-mac).',
  'string',
  'private'
)
ON CONFLICT (entity_type, field) DO NOTHING;

-- DOWN

-- 3. Drop visibility metadata values + field.
DELETE FROM memory_metadata
WHERE metadata_id = (SELECT id FROM metadata WHERE entity_type = 'memory' AND field = 'visibility');
DELETE FROM metadata WHERE entity_type = 'memory' AND field = 'visibility';

-- 2. Drop sync_to_codex metadata values + field.
DELETE FROM memory_metadata
WHERE metadata_id = (SELECT id FROM metadata WHERE entity_type = 'memory' AND field = 'sync_to_codex');
DELETE FROM metadata WHERE entity_type = 'memory' AND field = 'sync_to_codex';

-- 1. Rename sync_to_claude back to sync_to_disk (restore original description).
UPDATE metadata
SET field = 'sync_to_disk',
    description = 'When false, exclude this memory from disk sync (KF-RULES.md / KF-PROJECT-KNOWLEDGE.md auto-import). Content remains searchable.'
WHERE entity_type = 'memory' AND field = 'sync_to_claude';
