-- UP
ALTER TABLE kdag.job_queue ADD COLUMN manual_retry_claimed boolean NOT NULL DEFAULT false;

-- DOWN
ALTER TABLE kdag.job_queue DROP COLUMN manual_retry_claimed;
