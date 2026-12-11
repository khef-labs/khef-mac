-- UP
ALTER TABLE kdag.job_queue ADD COLUMN cancel_requested boolean NOT NULL DEFAULT false;

-- DOWN
ALTER TABLE kdag.job_queue DROP COLUMN cancel_requested;
