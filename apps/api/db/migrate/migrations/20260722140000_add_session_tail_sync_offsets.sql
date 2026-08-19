-- Migration: add tail-sync offsets to sessions for incremental parsing (DBG-002 Phase 2).
-- Created: 2026-07-22
--
-- The session watcher re-parsed the whole JSONL on every append. Phase 2 makes
-- the parse incremental: it seeks into the file and reads only the appended
-- records instead of the whole file.
--
-- Two byte offsets drive it, both NULL until the first tail-eligible sync (NULL
-- => always full parse):
--   synced_bytes           file size (bytes) at the last successful sync. Used to
--                          detect shrink/rewrite (size < synced_bytes => full
--                          re-parse) and to mark where genuinely-new records
--                          begin — usage token deltas are accumulated only from
--                          records at or past this offset so the already-counted
--                          trailing chunk is not double-counted.
--   chunk_boundary_offset  byte offset of the first JSONL record belonging to the
--                          last stored chunk (the trailing, still-growable one).
--                          The tail parse seeks here to rebuild the trailing chunk
--                          plus any new chunks; every earlier chunk is prefix-
--                          stable and left untouched.

-- UP
ALTER TABLE sessions
  ADD COLUMN synced_bytes BIGINT,
  ADD COLUMN chunk_boundary_offset BIGINT;

-- DOWN
ALTER TABLE sessions
  DROP COLUMN IF EXISTS chunk_boundary_offset,
  DROP COLUMN IF EXISTS synced_bytes;
