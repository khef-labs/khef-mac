-- Migration: Add Launch Context And Notify On Completion
-- Created: 2026-05-24T17:41:30.773Z
--
-- Adds explicit launch-context tracking to kdag.jobs so the executor
-- completion path can identify trigger-launched jobs without inferring
-- from the kdag.trigger_fires ledger (which has a race against fast jobs
-- that finish before the route writes the fire row's job_id).
--
-- Also adds notify_on_completion on kdag.triggers as the per-trigger
-- silencer for the new completion-notification feature. Defaults TRUE so
-- existing triggers opt in by default.
--
-- CHECK accepts 'schedule' from day one even though schedule support is
-- deferred — the column is future-shaped so adding schedule support later
-- is just a notifier branch, not a constraint change.

-- UP

ALTER TABLE kdag.jobs
  ADD COLUMN launched_by_kind VARCHAR(16) NOT NULL DEFAULT 'manual'
    CHECK (launched_by_kind IN ('manual', 'trigger', 'schedule', 'mcp'));

ALTER TABLE kdag.jobs
  ADD COLUMN launched_by_id UUID NULL;

CREATE INDEX idx_kdag_jobs_launched_by
  ON kdag.jobs (launched_by_kind, launched_by_id)
  WHERE launched_by_id IS NOT NULL;

ALTER TABLE kdag.triggers
  ADD COLUMN notify_on_completion BOOLEAN NOT NULL DEFAULT TRUE;

-- Global silencer for triggered-job completion notifications. Defaults true.
-- Per-trigger notify_on_completion is checked only when this global is true.
INSERT INTO settings (key, value, description, value_type)
VALUES (
  'notifications.triggered.enabled',
  'true',
  'When true, completed kdag jobs that were launched by a trigger raise an in-app notification (severity=success on completion, error on failure). Per-trigger notify_on_completion is checked only when this is true. Defaults true; turning off silences all triggered-job completion alerts globally.',
  'boolean'
)
ON CONFLICT (key) DO NOTHING;

-- DOWN

DELETE FROM settings WHERE key = 'notifications.triggered.enabled';

ALTER TABLE kdag.triggers
  DROP COLUMN IF EXISTS notify_on_completion;

DROP INDEX IF EXISTS kdag.idx_kdag_jobs_launched_by;

ALTER TABLE kdag.jobs
  DROP COLUMN IF EXISTS launched_by_id;

ALTER TABLE kdag.jobs
  DROP COLUMN IF EXISTS launched_by_kind;
