-- Migration: Add post-request scripts to kapi requests and runs
-- Created: 2026-07-29T09:00:00.000Z
--
-- Adds a third script slot to kapi requests: the post-request script. It runs
-- after the HTTP response arrives and before the test script, giving side
-- effects (extract a response value into an env var, chain state between
-- requests) a dedicated home separate from assertions. Env writes from post
-- scripts persist to the run's environment like pre/test writes, and the run
-- record captures the script's log, error, and env writes for auditing.

-- UP

ALTER TABLE kapi.requests
  ADD COLUMN post_script_content   TEXT NOT NULL DEFAULT '',
  ADD COLUMN post_script_language  VARCHAR(20) NOT NULL DEFAULT 'javascript',
  ADD CONSTRAINT kapi_requests_post_script_language CHECK (
    post_script_language IN ('javascript', 'shell')
  );

ALTER TABLE kapi.runs
  ADD COLUMN post_script_log TEXT,
  ADD COLUMN post_script_error TEXT,
  ADD COLUMN post_script_env_writes JSONB;

-- DOWN

ALTER TABLE kapi.runs
  DROP COLUMN post_script_log,
  DROP COLUMN post_script_error,
  DROP COLUMN post_script_env_writes;

ALTER TABLE kapi.requests
  DROP CONSTRAINT IF EXISTS kapi_requests_post_script_language,
  DROP COLUMN post_script_content,
  DROP COLUMN post_script_language;
