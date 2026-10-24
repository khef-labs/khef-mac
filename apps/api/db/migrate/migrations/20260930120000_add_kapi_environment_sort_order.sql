-- Add optional per-collection ordering to kapi environments

-- UP

ALTER TABLE kapi.environments
  ADD COLUMN sort_order INTEGER;

CREATE INDEX idx_kapi_environments_sort_order
  ON kapi.environments(collection_id, sort_order);

-- DOWN

DROP INDEX IF EXISTS kapi.idx_kapi_environments_sort_order;

ALTER TABLE kapi.environments
  DROP COLUMN IF EXISTS sort_order;
