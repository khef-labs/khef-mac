-- Migration: Create kdag.triggers for the background task runner (Phase B)
-- Created: 2026-05-22
--
-- A trigger fires a kdag job when a condition becomes true, debounced per
-- match. condition_type names a built-in evaluator (e.g. session_token_count);
-- condition_config is the evaluator-specific JSON. kdag_job_request is a
-- template that the evaluator's per-match override is top-level merged into.
-- job_definition_id is derived from kdag_job_request on every write.

-- UP
CREATE TABLE kdag.triggers (
  id                    UUID PRIMARY KEY DEFAULT uuid_generate_v7(),
  name                  VARCHAR(200) NOT NULL,
  description           TEXT,
  enabled               BOOLEAN NOT NULL DEFAULT true,
  condition_type        VARCHAR(50) NOT NULL,
  condition_config      JSONB NOT NULL DEFAULT '{}'::jsonb,
  debounce_seconds      INT NOT NULL DEFAULT 600,
  job_definition_id     UUID NOT NULL REFERENCES kdag.job_definitions(id) ON DELETE RESTRICT,
  kdag_job_request      JSONB NOT NULL,
  created_by_session_id VARCHAR(100),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT kdag_triggers_debounce_positive CHECK (debounce_seconds > 0)
);

CREATE INDEX idx_kdag_triggers_enabled ON kdag.triggers(condition_type) WHERE enabled = true;

CREATE TRIGGER set_updated_at_kdag_triggers
  BEFORE UPDATE ON kdag.triggers
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- DOWN
DROP TRIGGER IF EXISTS set_updated_at_kdag_triggers ON kdag.triggers;
DROP INDEX IF EXISTS kdag.idx_kdag_triggers_enabled;
DROP TABLE IF EXISTS kdag.triggers;
