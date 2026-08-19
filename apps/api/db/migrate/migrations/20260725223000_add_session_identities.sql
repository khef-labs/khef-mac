-- Migration: Add named session identities
-- Adds durable named identities that can move between physical session rows.

-- UP

CREATE TABLE session_identities (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v7(),
  name TEXT NOT NULL,
  normalized_name TEXT NOT NULL UNIQUE,
  current_session_id UUID REFERENCES sessions(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT session_identities_reserved_name_check
    CHECK (normalized_name !~ '^(me|all)$')
);

CREATE TABLE session_identity_members (
  identity_id UUID NOT NULL REFERENCES session_identities(id) ON DELETE CASCADE,
  session_id UUID NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (identity_id, session_id)
);

CREATE TABLE session_identity_events (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v7(),
  identity_id UUID NOT NULL REFERENCES session_identities(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  previous_session_id UUID REFERENCES sessions(id) ON DELETE SET NULL,
  current_session_id UUID REFERENCES sessions(id) ON DELETE SET NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE session_identity_summaries (
  identity_id UUID PRIMARY KEY REFERENCES session_identities(id) ON DELETE CASCADE,
  current_snapshot_id UUID NOT NULL REFERENCES session_summary_snapshots(id) ON DELETE CASCADE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE session_summary_snapshots
  ADD COLUMN identity_id UUID REFERENCES session_identities(id) ON DELETE SET NULL,
  ADD COLUMN source_session_id UUID REFERENCES sessions(id) ON DELETE SET NULL;

ALTER TABLE session_compactions
  ADD COLUMN identity_id UUID REFERENCES session_identities(id) ON DELETE SET NULL,
  ADD COLUMN source_session_id UUID REFERENCES sessions(id) ON DELETE SET NULL,
  ADD COLUMN source_chunk_index INTEGER;

CREATE INDEX idx_session_identities_current_session
  ON session_identities (current_session_id);

CREATE INDEX idx_session_identity_members_session
  ON session_identity_members (session_id);

CREATE INDEX idx_session_identity_events_identity_created
  ON session_identity_events (identity_id, created_at DESC);

CREATE INDEX idx_session_summary_snapshots_identity
  ON session_summary_snapshots (identity_id, created_at DESC)
  WHERE identity_id IS NOT NULL;

CREATE INDEX idx_session_summary_snapshots_source_session
  ON session_summary_snapshots (source_session_id, created_at DESC)
  WHERE source_session_id IS NOT NULL;

CREATE INDEX idx_session_compactions_identity
  ON session_compactions (identity_id, source_chunk_index)
  WHERE identity_id IS NOT NULL;

CREATE INDEX idx_session_compactions_source_session
  ON session_compactions (source_session_id, source_chunk_index)
  WHERE source_session_id IS NOT NULL;

-- DOWN

DROP INDEX IF EXISTS idx_session_compactions_source_session;
DROP INDEX IF EXISTS idx_session_compactions_identity;
DROP INDEX IF EXISTS idx_session_summary_snapshots_source_session;
DROP INDEX IF EXISTS idx_session_summary_snapshots_identity;
DROP INDEX IF EXISTS idx_session_identity_events_identity_created;
DROP INDEX IF EXISTS idx_session_identity_members_session;
DROP INDEX IF EXISTS idx_session_identities_current_session;

ALTER TABLE session_compactions
  DROP COLUMN IF EXISTS source_chunk_index,
  DROP COLUMN IF EXISTS source_session_id,
  DROP COLUMN IF EXISTS identity_id;

ALTER TABLE session_summary_snapshots
  DROP COLUMN IF EXISTS source_session_id,
  DROP COLUMN IF EXISTS identity_id;

DROP TABLE IF EXISTS session_identity_summaries;
DROP TABLE IF EXISTS session_identity_events;
DROP TABLE IF EXISTS session_identity_members;
DROP TABLE IF EXISTS session_identities;
