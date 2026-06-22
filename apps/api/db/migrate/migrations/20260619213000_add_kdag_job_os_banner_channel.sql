-- Migration: add native OS banner opt-in for kdag jobs.
-- Created: 2026-06-19
--
-- notify_os_banner is a per-job delivery-channel opt-in. When true, the kdag
-- completion notifier may post a server-side native macOS banner after a run
-- completes or fails. The global notifications.desktop.os_banner setting still
-- acts as the master kill switch, and trigger-launched jobs still honor the
-- trigger's notify_on_completion flag.

-- UP
ALTER TABLE kdag.jobs
  ADD COLUMN notify_os_banner BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX idx_kdag_jobs_notify_os_banner
  ON kdag.jobs (notify_os_banner)
  WHERE notify_os_banner = true;

-- DOWN
DROP INDEX IF EXISTS kdag.idx_kdag_jobs_notify_os_banner;
ALTER TABLE kdag.jobs DROP COLUMN IF EXISTS notify_os_banner;
