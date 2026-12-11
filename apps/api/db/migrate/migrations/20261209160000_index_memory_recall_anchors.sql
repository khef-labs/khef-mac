-- UP
-- Parent content and chunk vectors already have GIN indexes. Keep title/tag
-- anchor generation independently indexable rather than concatenating vectors.
CREATE INDEX IF NOT EXISTS idx_memories_recall_title_tsv
  ON memories USING gin (to_tsvector('english', coalesce(title, '')));
CREATE INDEX IF NOT EXISTS idx_tags_recall_name_tsv
  ON tags USING gin (to_tsvector('english', coalesce(name, '')));

-- DOWN
DROP INDEX IF EXISTS idx_tags_recall_name_tsv;
DROP INDEX IF EXISTS idx_memories_recall_title_tsv;
