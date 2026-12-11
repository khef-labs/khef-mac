-- UP
CREATE SCHEMA IF NOT EXISTS browser;
CREATE TABLE browser.tab_captures (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  observed_at timestamptz NOT NULL,
  machine text NOT NULL,
  instance text,
  source text NOT NULL CHECK (source IN ('manual','scheduled')),
  job_id uuid UNIQUE,
  outcome text NOT NULL CHECK (outcome IN ('ok','closed','error')),
  message text
);
CREATE INDEX tab_captures_time ON browser.tab_captures(observed_at);
CREATE TABLE browser.tab_observations (
  capture_id uuid NOT NULL REFERENCES browser.tab_captures ON DELETE CASCADE,
  tab_id text NOT NULL,
  window_id text NOT NULL,
  window_position integer NOT NULL,
  tab_position integer NOT NULL,
  title text NOT NULL,
  url text NOT NULL,
  host text NOT NULL,
  PRIMARY KEY(capture_id,tab_id)
);
-- DOWN
DROP TABLE browser.tab_observations;
DROP TABLE browser.tab_captures;
