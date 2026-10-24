-- UP
-- A session owns its summaries. Jobs are disposable generation provenance.
ALTER TABLE session_summary_snapshots
  ALTER COLUMN job_run_id DROP NOT NULL,
  ADD COLUMN assistant_handle VARCHAR(100),
  ADD COLUMN definition_key TEXT;

UPDATE session_summary_snapshots sss
SET assistant_handle = a.handle, definition_key = jd.key
FROM kdag.job_runs jr
JOIN kdag.jobs j ON j.id = jr.job_id
LEFT JOIN assistants a ON a.id = j.assistant_id
LEFT JOIN kdag.job_definitions jd ON jd.id = j.definition_id
WHERE sss.job_run_id = jr.id;

ALTER TABLE session_summary_snapshots
  DROP CONSTRAINT session_summary_snapshots_job_run_id_fkey,
  ADD CONSTRAINT session_summary_snapshots_job_run_id_fkey
    FOREIGN KEY (job_run_id) REFERENCES kdag.job_runs(id) ON DELETE SET NULL;

-- Capture provenance for every writer, including API versions running during
-- deployment. SET NULL on parent deletion leaves captured fields unchanged.
CREATE OR REPLACE FUNCTION capture_summary_snapshot_provenance() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  generated_by TEXT;
  generated_with TEXT;
BEGIN
  IF NEW.job_run_id IS NOT NULL THEN
    SELECT a.handle, jd.key INTO generated_by, generated_with
    FROM kdag.job_runs jr
    JOIN kdag.jobs j ON j.id = jr.job_id
    LEFT JOIN assistants a ON a.id = j.assistant_id
    LEFT JOIN kdag.job_definitions jd ON jd.id = j.definition_id
    WHERE jr.id = NEW.job_run_id;
    NEW.assistant_handle := COALESCE(NEW.assistant_handle, generated_by);
    NEW.definition_key := COALESCE(NEW.definition_key, generated_with);
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER capture_summary_snapshot_provenance
BEFORE INSERT OR UPDATE OF job_run_id ON session_summary_snapshots
FOR EACH ROW EXECUTE FUNCTION capture_summary_snapshot_provenance();

-- DOWN
-- Refuse to destroy summaries that no longer have a generating job.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM session_summary_snapshots WHERE job_run_id IS NULL) THEN
    RAISE EXCEPTION 'Cannot restore required job provenance while independent summaries exist';
  END IF;
END $$;
DROP TRIGGER capture_summary_snapshot_provenance ON session_summary_snapshots;
DROP FUNCTION capture_summary_snapshot_provenance();
ALTER TABLE session_summary_snapshots
  DROP CONSTRAINT session_summary_snapshots_job_run_id_fkey,
  ADD CONSTRAINT session_summary_snapshots_job_run_id_fkey
    FOREIGN KEY (job_run_id) REFERENCES kdag.job_runs(id) ON DELETE CASCADE,
  ALTER COLUMN job_run_id SET NOT NULL,
  DROP COLUMN assistant_handle,
  DROP COLUMN definition_key;
