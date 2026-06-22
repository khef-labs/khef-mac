-- Migration: Create Session Rehydrate Summaries
-- Created: 2026-05-20T21:59:06.961Z

-- A rehydrate summary is a lean form of an archival session summary, distilled
-- by the single-step `session-rehydrate` kdag definition. One rehydrate per
-- (session, source archival snapshot) — regenerating replaces it. Persisted by
-- the kdag executor's session_rehydrate branch, mirroring upsertSessionSummary.

-- UP
CREATE TABLE session_rehydrate_summaries (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v7(),
  session_id UUID NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  source_snapshot_id UUID NOT NULL REFERENCES session_summary_snapshots(id) ON DELETE CASCADE,
  job_run_id UUID,
  content TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (session_id, source_snapshot_id)
);

CREATE INDEX idx_session_rehydrate_summaries_session ON session_rehydrate_summaries (session_id);

-- New kdag job type that triggers the executor's rehydrate-persist branch.
INSERT INTO kdag.job_types (key, description)
VALUES ('session_rehydrate', 'Distill an archival session summary into a lean rehydration summary')
ON CONFLICT (key) DO NOTHING;

-- Input type carrying the source archival snapshot id through to the executor.
INSERT INTO kdag.input_types (key, description, format)
VALUES ('source_snapshot', 'Archival session_summary_snapshots id a rehydrate summary is distilled from', 'text')
ON CONFLICT (key) DO NOTHING;

-- DOWN
DELETE FROM kdag.input_types WHERE key = 'source_snapshot';
DELETE FROM kdag.job_types WHERE key = 'session_rehydrate';
DROP TABLE IF EXISTS session_rehydrate_summaries;
