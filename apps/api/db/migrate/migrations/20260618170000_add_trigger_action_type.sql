-- Migration: Add an action discriminator to kdag.triggers (Phase 1 — advisory
-- triggers). Created: 2026-06-18
--
-- Until now every trigger fired a kdag job: job_definition_id + kdag_job_request
-- were NOT NULL and processTriggers turned every match into
-- createAndRunKdagJobFromRequest(...). The auto-summarize v2 advisory trigger has
-- NO job — it only raises an in-app notification. Model that with an action_type:
--
--   'kdag_job'     (default) — requires job_definition_id AND kdag_job_request.
--                  Existing behavior; every current row is this.
--   'notification' — requires NEITHER. processTriggers raises a notification and
--                  records a trigger_fires row with the new terminal status
--                  'notified'. No job, no run, ever.
--
-- The job columns become NULLABLE so notification triggers can omit them, guarded
-- by a CHECK that keeps kdag_job triggers complete.

-- UP
ALTER TABLE kdag.triggers
  ADD COLUMN action_type VARCHAR(20) NOT NULL DEFAULT 'kdag_job';

ALTER TABLE kdag.triggers
  ADD CONSTRAINT kdag_triggers_action_type_check
  CHECK (action_type IN ('kdag_job', 'notification'));

-- Drop NOT NULL so notification triggers can leave job wiring empty.
ALTER TABLE kdag.triggers ALTER COLUMN job_definition_id DROP NOT NULL;
ALTER TABLE kdag.triggers ALTER COLUMN kdag_job_request  DROP NOT NULL;

-- Per-action completeness: kdag_job needs both job columns; notification needs
-- neither (must be NULL so a stale request can't be fired by accident).
ALTER TABLE kdag.triggers
  ADD CONSTRAINT kdag_triggers_action_shape_check
  CHECK (
    (action_type = 'kdag_job'
       AND job_definition_id IS NOT NULL
       AND kdag_job_request IS NOT NULL)
    OR
    (action_type = 'notification'
       AND job_definition_id IS NULL
       AND kdag_job_request IS NULL)
  );

-- Allow the 'notified' terminal status on the fire ledger (distinct from
-- 'queued', which implies a job/run exists).
ALTER TABLE kdag.trigger_fires DROP CONSTRAINT IF EXISTS kdag_trigger_fires_status_check;
ALTER TABLE kdag.trigger_fires
  ADD CONSTRAINT kdag_trigger_fires_status_check
  CHECK (status IN ('claimed', 'queued', 'notified', 'failed_to_create', 'failed_to_run', 'abandoned', 'skipped'));

-- DOWN
-- Restore the pre-notification status set. Any 'notified' rows would violate the
-- old CHECK, so drop them first (they are advisory-only ledger entries, safe to
-- discard on a downgrade).
DELETE FROM kdag.trigger_fires WHERE status = 'notified';
ALTER TABLE kdag.trigger_fires DROP CONSTRAINT IF EXISTS kdag_trigger_fires_status_check;
ALTER TABLE kdag.trigger_fires
  ADD CONSTRAINT kdag_trigger_fires_status_check
  CHECK (status IN ('claimed', 'queued', 'failed_to_create', 'failed_to_run', 'abandoned', 'skipped'));

-- Drop notification triggers before reinstating NOT NULL (they have NULL job
-- columns and would block the constraint).
DELETE FROM kdag.triggers WHERE action_type = 'notification';
ALTER TABLE kdag.triggers DROP CONSTRAINT IF EXISTS kdag_triggers_action_shape_check;
ALTER TABLE kdag.triggers ALTER COLUMN job_definition_id SET NOT NULL;
ALTER TABLE kdag.triggers ALTER COLUMN kdag_job_request  SET NOT NULL;
ALTER TABLE kdag.triggers DROP CONSTRAINT IF EXISTS kdag_triggers_action_type_check;
ALTER TABLE kdag.triggers DROP COLUMN action_type;
