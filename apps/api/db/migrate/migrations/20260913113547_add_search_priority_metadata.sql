-- Migration: Add search_priority metadata and backfill commit-attribution records
--
-- Memory search ranked purely on text relevance, so bookkeeping records competed
-- on equal footing with the documentation that answers a question. Of 271
-- `reference` memories, 147 were `commit-attribution-*` logs averaging 704
-- characters — short, keyword-dense, written to be appended to rather than read.
-- They routinely outranked the canonical document: for "database explorer",
-- `commit-attribution-elna` placed first and `ctx-dbx-database-explorer` third.
--
-- `search_priority` makes that judgement explicit and editable per memory,
-- rather than inferring it from a handle prefix at query time. The prefix is
-- used ONCE here as a migration selector; runtime ranking never looks at it, so
-- a bookkeeping memory named anything else is demoted just the same, and a
-- commit log renamed tomorrow keeps its classification.

-- UP

INSERT INTO metadata (entity_type, field, description, value_type, default_value)
VALUES (
  'memory',
  'search_priority',
  'Search authority class: canonical (deliberately preferred answer), normal (default), or bookkeeping (audit/log material that stays findable but should not outrank documentation).',
  'string',
  'normal'
)
ON CONFLICT (entity_type, field) DO NOTHING;

-- Backfill: existing commit-attribution logs are bookkeeping.
WITH md AS (
  SELECT id FROM metadata WHERE entity_type = 'memory' AND field = 'search_priority'
)
INSERT INTO memory_metadata (memory_id, metadata_id, value)
SELECT m.id, md.id, 'bookkeeping'
FROM memories m
CROSS JOIN md
WHERE m.handle LIKE 'commit-attribution-%'
ON CONFLICT (memory_id, metadata_id) DO UPDATE SET value = 'bookkeeping', updated_at = NOW();

-- DOWN

DELETE FROM memory_metadata
WHERE metadata_id = (SELECT id FROM metadata WHERE entity_type = 'memory' AND field = 'search_priority');
DELETE FROM metadata WHERE entity_type = 'memory' AND field = 'search_priority';
