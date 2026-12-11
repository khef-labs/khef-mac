-- Migration: Retire verified ping runs stranded by the pending/queued start regression.
-- Keep their jobs and run IDs for the schedule history; never replay old keepalives.
-- UP
DO $$
BEGIN
  -- Lock each owning job before checking for newer executions. Inserting a
  -- sibling run needs a foreign-key lock on this row, so it cannot race the
  -- final single-run check. Lock run rows too, fencing concurrent starts and
  -- new step/queue references before rechecking eligibility.
  PERFORM j.id
    FROM kdag.jobs j
    JOIN kdag.job_definitions jd ON jd.id = j.definition_id
   WHERE j.launched_by_kind = 'schedule'
     AND jd.key = 'ping-active-sessions'
     AND EXISTS (
       SELECT 1 FROM kdag.job_runs jr
        WHERE jr.job_id = j.id AND jr.status = 'pending'
          AND jr.started_at IS NULL
          AND jr.created_at < TIMESTAMPTZ '2026-11-16 21:28:00+00'
     )
   ORDER BY j.id
   FOR UPDATE OF j;

  PERFORM jr.id
    FROM kdag.job_runs jr
    JOIN kdag.jobs j ON j.id = jr.job_id
    JOIN kdag.job_definitions jd ON jd.id = j.definition_id
   WHERE j.launched_by_kind = 'schedule'
     AND jd.key = 'ping-active-sessions'
     AND jr.status = 'pending'
     AND jr.started_at IS NULL
     AND jr.created_at < TIMESTAMPTZ '2026-11-16 21:28:00+00'
   ORDER BY jr.id
   FOR UPDATE OF jr;

  UPDATE kdag.job_runs jr
     SET status = 'failed',
         error = 'Never started: pending/queued start regression; retired without replay',
         completed_at = NOW()
    FROM kdag.jobs j
    JOIN kdag.job_definitions jd ON jd.id = j.definition_id
   WHERE jr.job_id = j.id
     AND j.launched_by_kind = 'schedule'
     AND jd.key = 'ping-active-sessions'
     AND jr.created_at < TIMESTAMPTZ '2026-11-16 21:28:00+00'
     AND jr.status = 'pending'
     AND jr.started_at IS NULL
     AND jr.completed_at IS NULL
     AND NOT EXISTS (SELECT 1 FROM kdag.job_runs other WHERE other.job_id = j.id AND other.id <> jr.id)
     AND NOT EXISTS (SELECT 1 FROM kdag.job_steps step WHERE step.job_run_id = jr.id)
     AND NOT EXISTS (SELECT 1 FROM kdag.job_queue queue WHERE queue.run_id = jr.id)
     AND NOT EXISTS (SELECT 1 FROM kdag.job_outputs output WHERE output.job_run_id = jr.id);
END $$;

-- DOWN
-- Deliberately do not revive retired executions when rolling back the schema.
