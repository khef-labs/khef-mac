-- Migration: Persist Codex provider quota snapshots and assistant-specific usage settings.

-- UP

ALTER TABLE sessions
  ADD COLUMN provider_rate_limits JSONB,
  ADD COLUMN provider_rate_limits_at TIMESTAMPTZ;

CREATE INDEX sessions_provider_rate_limits_at_idx
  ON sessions(provider_rate_limits_at DESC)
  WHERE provider_rate_limits IS NOT NULL;

INSERT INTO settings (key, value, description, value_type)
VALUES
  ('usage.codex.dailyLimitUsd', '0', 'Optional daily Codex API-equivalent spend pacing limit in USD; zero disables it', 'number'),
  ('usage.codex.dailyWarnPercent', '85', 'Daily Codex API-equivalent spend warning threshold percent', 'number'),
  ('usage.codex.quotaWarnPercent', '85', 'Codex provider quota warning threshold percent', 'number'),
  ('usage.codex.bellEnabled', 'true', 'Enable Codex provider quota and optional daily spend notifications', 'boolean')
ON CONFLICT (key) DO NOTHING;

-- DOWN

DELETE FROM settings
WHERE key IN (
  'usage.codex.dailyLimitUsd',
  'usage.codex.dailyWarnPercent',
  'usage.codex.quotaWarnPercent',
  'usage.codex.bellEnabled'
);

DROP INDEX IF EXISTS sessions_provider_rate_limits_at_idx;

ALTER TABLE sessions
  DROP COLUMN IF EXISTS provider_rate_limits_at,
  DROP COLUMN IF EXISTS provider_rate_limits;
