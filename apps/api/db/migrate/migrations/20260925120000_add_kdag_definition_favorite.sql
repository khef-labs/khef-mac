-- Add favorite flag to Kdag job definitions

-- UP

ALTER TABLE kdag.job_definitions
  ADD COLUMN is_favorite BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX idx_kdag_job_definitions_favorite
  ON kdag.job_definitions(is_favorite)
  WHERE is_favorite = TRUE;

-- DOWN

DROP INDEX IF EXISTS kdag.idx_kdag_job_definitions_favorite;

ALTER TABLE kdag.job_definitions
  DROP COLUMN IF EXISTS is_favorite;
