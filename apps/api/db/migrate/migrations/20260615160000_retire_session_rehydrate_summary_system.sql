-- Migration: Retire Session Rehydrate Summary System
-- Created: 2026-06-15T16:00:00Z

-- UP

-- Remove the retired persisted artifact. Historical kdag jobs remain intact.
DROP TABLE IF EXISTS session_rehydrate_summaries;

-- Remove the retired definition so new session-rehydrate jobs cannot be
-- created through the generic kdag definition API. Historical jobs keep their
-- job_type_id and inputs; definition_id is nullable and only identifies the
-- blueprint that created the job.
UPDATE kdag.jobs
   SET definition_id = NULL
 WHERE definition_id IN (
   SELECT id FROM kdag.job_definitions WHERE key = 'session-rehydrate'
 );

DELETE FROM kdag.job_definition_inputs
 WHERE definition_id IN (
   SELECT id FROM kdag.job_definitions WHERE key = 'session-rehydrate'
 );

DELETE FROM kdag.job_definition_steps
 WHERE definition_id IN (
   SELECT id FROM kdag.job_definitions WHERE key = 'session-rehydrate'
 );

-- kdag.triggers.job_definition_id and kdag.schedules.job_definition_id are
-- NOT NULL with ON DELETE RESTRICT, so any row still pointing at the retired
-- definition blocks the definition delete below. The seed file for the
-- auto-rehydrate trigger was removed in an earlier commit, but the seeder is
-- an upsert and never deletes an already-seeded row, so existing dev DBs still
-- carry a disabled "auto-generate rehydrate summary" trigger. Remove any such
-- trigger/schedule first. Deleting a trigger cascades to its kdag.trigger_fires
-- ledger rows automatically.
DELETE FROM kdag.triggers
 WHERE job_definition_id IN (
   SELECT id FROM kdag.job_definitions WHERE key = 'session-rehydrate'
 );

DELETE FROM kdag.schedules
 WHERE job_definition_id IN (
   SELECT id FROM kdag.job_definitions WHERE key = 'session-rehydrate'
 );

DELETE FROM kdag.job_definitions
 WHERE key = 'session-rehydrate';

-- The retired prompt is no longer seeded or referenced after the definition is
-- removed. prompt_snapshots.prompt_id is ON DELETE CASCADE, so deleting the
-- prompt alone would clear its snapshots; we delete snapshots explicitly first
-- to keep the intent obvious and stay correct if that cascade ever changes.
DELETE FROM prompt_snapshots
 WHERE prompt_id IN (
   SELECT id FROM prompts WHERE handle = 'distill-rehydrate-summary'
 );

DELETE FROM prompts
 WHERE handle = 'distill-rehydrate-summary';

-- These registry rows are shared by historical rows in existing databases.
-- Remove them only on clean/new databases where nothing still references them.
DELETE FROM kdag.input_types it
 WHERE it.key = 'source_snapshot'
   AND NOT EXISTS (
     SELECT 1 FROM kdag.job_inputs ji WHERE ji.input_type_id = it.id
   )
   AND NOT EXISTS (
     SELECT 1 FROM kdag.job_definition_inputs jdi WHERE jdi.input_type_id = it.id
   );

DELETE FROM kdag.job_types jt
 WHERE jt.key = 'session_rehydrate'
   AND NOT EXISTS (
     SELECT 1 FROM kdag.jobs j WHERE j.job_type_id = jt.id
   );

-- DOWN

CREATE TABLE IF NOT EXISTS session_rehydrate_summaries (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v7(),
  session_id UUID NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  source_snapshot_id UUID NOT NULL REFERENCES session_summary_snapshots(id) ON DELETE CASCADE,
  job_run_id UUID,
  content TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (session_id, source_snapshot_id)
);

CREATE INDEX IF NOT EXISTS idx_session_rehydrate_summaries_session
  ON session_rehydrate_summaries (session_id);

INSERT INTO kdag.job_types (key, description)
VALUES ('session_rehydrate', 'Distill an archival session summary into a lean rehydration summary')
ON CONFLICT (key) DO NOTHING;

INSERT INTO kdag.input_types (key, description, format)
VALUES ('source_snapshot', 'Archival session_summary_snapshots id a rehydrate summary is distilled from', 'text')
ON CONFLICT (key) DO NOTHING;
