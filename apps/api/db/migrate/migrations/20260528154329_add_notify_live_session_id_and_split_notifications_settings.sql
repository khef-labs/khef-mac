-- Migration: Add Notify Live Session Id And Split Notifications Settings
-- Created: 2026-05-28T20:43:29.368Z
--
-- Phase 1 of plan-job-completion-live-messages:
--
-- 1. Adds kdag.jobs.notify_live_session_id (VARCHAR(100), NULL). Holds the
--    file UUID (sessions.session_id) of the session that should get a live
--    message when this job completes. Type matches sessions.session_id (not
--    sessions.id) because that's what sendLiveMessage / check_live_messages
--    address by. No FK — sessions can be deleted between job-create and
--    job-complete, and we silently drop the live message in that case.
--
-- 2. Renames the existing notifications.triggered.enabled setting to
--    notifications.triggered.bell. Trigger-scoped: global on/off for in-app
--    bell + toast on triggered-job completion. Uses the collision-safe
--    INSERT...ON CONFLICT DO NOTHING / DELETE pattern so it works whether
--    the old key, the new key, both, or neither already exist on a given DB
--    (covers dev branches that might have hand-set the new key during
--    development).
--
-- 3. Adds a new notifications.kdag.live_message setting (default true).
--    Channel-scoped: global on/off for live-message delivery on any job
--    completion (trigger / schedule / manual / mcp) whose
--    notify_live_session_id is set.
--
-- The intentional asymmetry in setting names (triggered.bell vs
-- kdag.live_message) reflects scope: bell is a trigger-only concept (manual
-- jobs already show in the kdag jobs page UI without a bell), live messages
-- apply to any job with a target.

-- UP

-- Step 1: column on kdag.jobs.
ALTER TABLE kdag.jobs
  ADD COLUMN notify_live_session_id VARCHAR(100) NULL;

-- Optional partial index for "show me all jobs that will notify session X".
-- Not load-bearing; the notifier doesn't query this — but the kdag jobs page
-- may want to filter by target later.
CREATE INDEX idx_kdag_jobs_notify_live_session_id
  ON kdag.jobs (notify_live_session_id)
  WHERE notify_live_session_id IS NOT NULL;

-- Step 2: rename old bell setting to new key (collision-safe).
-- Carries the user's current value forward if the old key exists.
INSERT INTO settings (key, value, value_type, description)
SELECT 'notifications.triggered.bell', value, value_type,
       'Trigger-launched job in-app bell + toast notifications. Trigger-scoped: only triggered jobs ever produce bell notifications; manual / mcp / schedule jobs are silent for this channel regardless of this setting.'
  FROM settings WHERE key = 'notifications.triggered.enabled'
  ON CONFLICT (key) DO NOTHING;

DELETE FROM settings WHERE key = 'notifications.triggered.enabled';

-- Insert default for the bell key if neither the old nor the new key was
-- present (fresh DB never had notifications wired up).
INSERT INTO settings (key, value, value_type, description)
VALUES ('notifications.triggered.bell', 'true', 'boolean',
        'Trigger-launched job in-app bell + toast notifications. Trigger-scoped: only triggered jobs ever produce bell notifications; manual / mcp / schedule jobs are silent for this channel regardless of this setting.')
  ON CONFLICT (key) DO NOTHING;

-- Step 3: new live-message setting.
INSERT INTO settings (key, value, value_type, description)
VALUES ('notifications.kdag.live_message', 'true', 'boolean',
        'Send a live message to kdag.jobs.notify_live_session_id on job completion. Channel-scoped: applies to any job (trigger / schedule / manual / mcp) whose notify_live_session_id is set. Per-trigger notify_on_completion still gates this channel for trigger-launched jobs.')
  ON CONFLICT (key) DO NOTHING;

-- DOWN

-- Reverse Step 3: drop the live-message setting.
DELETE FROM settings WHERE key = 'notifications.kdag.live_message';

-- Reverse Step 2: restore the old bell setting key from the new one
-- (collision-safe, same shape as UP).
INSERT INTO settings (key, value, value_type, description)
SELECT 'notifications.triggered.enabled', value, value_type,
       'Enable / disable in-app notifications for triggered kdag job completions.'
  FROM settings WHERE key = 'notifications.triggered.bell'
  ON CONFLICT (key) DO NOTHING;

DELETE FROM settings WHERE key = 'notifications.triggered.bell';

INSERT INTO settings (key, value, value_type, description)
VALUES ('notifications.triggered.enabled', 'true', 'boolean',
        'Enable / disable in-app notifications for triggered kdag job completions.')
  ON CONFLICT (key) DO NOTHING;

-- Reverse Step 1: drop column + index.
DROP INDEX IF EXISTS kdag.idx_kdag_jobs_notify_live_session_id;
ALTER TABLE kdag.jobs DROP COLUMN notify_live_session_id;
