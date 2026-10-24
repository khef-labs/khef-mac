-- UP
-- Model-written plaintext accounts of Codex's opaque compaction state. Key by
-- event time rather than chunk index so re-chunking cannot discard the account.
CREATE TABLE session_compaction_summaries (
  session_id VARCHAR(100) NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  event_at TIMESTAMPTZ NOT NULL,
  content TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (session_id, event_at)
);

-- DOWN
DROP TABLE IF EXISTS session_compaction_summaries;
