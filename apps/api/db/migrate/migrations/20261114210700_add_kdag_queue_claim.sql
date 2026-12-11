-- UP
ALTER TABLE kdag.job_queue ADD COLUMN claimed_at timestamptz;
ALTER TABLE kdag.job_runs ADD COLUMN step_timeout_ms integer;
ALTER TABLE kdag.job_runs ADD COLUMN batch_delay_ms integer;
ALTER TABLE kdag.job_runs ADD COLUMN inflight_retry_safe boolean NOT NULL DEFAULT false;

-- DOWN
ALTER TABLE kdag.job_queue DROP COLUMN claimed_at;
ALTER TABLE kdag.job_runs DROP COLUMN step_timeout_ms;
ALTER TABLE kdag.job_runs DROP COLUMN batch_delay_ms;
ALTER TABLE kdag.job_runs DROP COLUMN inflight_retry_safe;
