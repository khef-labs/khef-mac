-- Migration: Preserve Google comment identities during resync
-- UP
ALTER TABLE comments ADD COLUMN anchor_valid BOOLEAN NOT NULL DEFAULT TRUE;

CREATE TABLE google_comment_sources (
  memory_id UUID NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  document_id TEXT NOT NULL,
  remote_id TEXT NOT NULL,
  comment_id UUID NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
  remote_state JSONB NOT NULL,
  quoted_text TEXT,
  PRIMARY KEY (memory_id, document_id, remote_id),
  UNIQUE (comment_id)
);

CREATE INDEX idx_comments_parent_page ON comments(entity_type,entity_id,id) WHERE parent_comment_id IS NULL;
CREATE INDEX idx_comments_reply_page ON comments(entity_type,entity_id,parent_comment_id,id) WHERE parent_comment_id IS NOT NULL;

-- DOWN
DROP INDEX idx_comments_reply_page;
DROP INDEX idx_comments_parent_page;
DROP TABLE google_comment_sources;
ALTER TABLE comments DROP COLUMN anchor_valid;
