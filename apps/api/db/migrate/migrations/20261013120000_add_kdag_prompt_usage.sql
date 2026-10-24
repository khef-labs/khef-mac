-- UP
CREATE TABLE kdag.prompt_usage (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v7(),
  job_run_id UUID REFERENCES kdag.job_runs(id) ON DELETE SET NULL,
  project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
  assistant_handle TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens BIGINT NOT NULL DEFAULT 0,
  output_tokens BIGINT NOT NULL DEFAULT 0,
  cache_creation_tokens BIGINT NOT NULL DEFAULT 0,
  cache_read_tokens BIGINT NOT NULL DEFAULT 0,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_kdag_prompt_usage_assistant_recorded
  ON kdag.prompt_usage (assistant_handle, recorded_at);
CREATE INDEX idx_kdag_prompt_usage_project_recorded
  ON kdag.prompt_usage (project_id, recorded_at);

-- DOWN
DROP TABLE kdag.prompt_usage;
