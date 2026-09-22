-- Migration: Store assistant token usage in local-day/hour buckets.

-- UP

CREATE TABLE session_usage_daily (
  session_id UUID NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  day DATE NOT NULL,
  hour SMALLINT NOT NULL CHECK (hour BETWEEN 0 AND 23),
  model VARCHAR(100) NOT NULL DEFAULT 'unknown',
  input_tokens BIGINT NOT NULL DEFAULT 0,
  output_tokens BIGINT NOT NULL DEFAULT 0,
  cache_creation_tokens BIGINT NOT NULL DEFAULT 0,
  cache_read_tokens BIGINT NOT NULL DEFAULT 0,
  turn_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (session_id, day, hour, model)
);

CREATE INDEX session_usage_daily_day_idx ON session_usage_daily(day);

INSERT INTO settings (key, value, description, value_type)
VALUES
  ('usage.dailyLimitUsd', '250', 'Daily Claude API-equivalent spend limit in USD', 'number'),
  ('usage.warnPercent', '85', 'Daily Claude spend warning threshold percent', 'number'),
  ('usage.timezone', '', 'IANA timezone for daily usage buckets; blank uses the API host timezone', 'string'),
  ('usage.bellEnabled', 'true', 'Enable daily Claude spend bell and toast notifications', 'boolean')
ON CONFLICT (key) DO NOTHING;

-- DOWN

DELETE FROM settings
WHERE key IN ('usage.dailyLimitUsd', 'usage.warnPercent', 'usage.timezone', 'usage.bellEnabled');

DROP INDEX IF EXISTS session_usage_daily_day_idx;
DROP TABLE IF EXISTS session_usage_daily;
