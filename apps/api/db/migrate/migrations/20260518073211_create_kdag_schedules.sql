-- Migration: Create kdag.schedules for the background task runner
-- Created: 2026-05-18

-- UP
CREATE TABLE kdag.schedules (
  id                    UUID PRIMARY KEY DEFAULT uuid_generate_v7(),
  name                  VARCHAR(200) NOT NULL,
  description           TEXT,
  enabled               BOOLEAN NOT NULL DEFAULT true,
  cron_expression       VARCHAR(100) NOT NULL,
  timezone              VARCHAR(50) NOT NULL DEFAULT 'UTC',
  job_definition_id     UUID NOT NULL REFERENCES kdag.job_definitions(id) ON DELETE RESTRICT,
  kdag_job_request      JSONB NOT NULL,
  next_run_at           TIMESTAMPTZ NOT NULL,
  misfire_policy        VARCHAR(20) NOT NULL DEFAULT 'fire_once',
  catch_up_max          INT NOT NULL DEFAULT 50,
  created_by_session_id VARCHAR(100),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT kdag_schedules_misfire_policy_check CHECK (misfire_policy IN ('skip', 'fire_once', 'catch_up')),
  CONSTRAINT kdag_schedules_catch_up_max_positive CHECK (catch_up_max > 0)
);

CREATE INDEX idx_kdag_schedules_due ON kdag.schedules(next_run_at) WHERE enabled = true;

CREATE TRIGGER set_updated_at_kdag_schedules
  BEFORE UPDATE ON kdag.schedules
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- DOWN
DROP TRIGGER IF EXISTS set_updated_at_kdag_schedules ON kdag.schedules;
DROP INDEX IF EXISTS kdag.idx_kdag_schedules_due;
DROP TABLE IF EXISTS kdag.schedules;
