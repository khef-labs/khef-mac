-- Migration: Create Session Compactions
-- Created: 2026-05-20T02:15:04.753Z

-- Materializes session compaction events (previously derived on the fly from
-- session_chunks in the consolidate path) into a queryable table. A compaction
-- is either a Claude /compact continuation prompt ('User: This session is being
-- continued%') or a Codex context-compaction marker ('[Tool: context_compaction]').
-- One row per matching chunk. Kept current by the session sync (upsertSession);
-- backfilled here from existing chunks.

-- UP
CREATE TABLE session_compactions (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v7(),
  session_id UUID NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL,
  kind VARCHAR(40) NOT NULL,
  content TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (session_id, chunk_index)
);

CREATE INDEX idx_session_compactions_session ON session_compactions (session_id, chunk_index);

-- Backfill from existing session_chunks using the same patterns the sync uses.
INSERT INTO session_compactions (session_id, chunk_index, kind, content)
SELECT
  session_id,
  chunk_index,
  CASE
    WHEN content LIKE 'User: This session is being continued%' THEN 'continuation'
    ELSE 'context_compaction'
  END AS kind,
  content
FROM session_chunks
WHERE content LIKE 'User: This session is being continued%'
   OR content LIKE '%[Tool: context_compaction]%'
ON CONFLICT (session_id, chunk_index) DO NOTHING;

-- DOWN
DROP TABLE IF EXISTS session_compactions;
