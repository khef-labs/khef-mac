-- UP
-- Older sync treated artifact-prefixed continuation prompts as ordinary turns.
-- Invalidate both skip and tail-parse watermarks so the next normal sync rebuilds
-- the complete transcript, including historical compactions and context counters.
-- Keep existing chunks available until their source file is successfully synced.
UPDATE sessions s
   SET file_size = 0, synced_bytes = NULL, chunk_boundary_offset = NULL
  FROM assistants a
 WHERE s.assistant_id = a.id AND a.handle = 'claude-code'
   AND (s.file_size IS DISTINCT FROM 0 OR s.synced_bytes IS NOT NULL OR s.chunk_boundary_offset IS NOT NULL)
   AND EXISTS (
     SELECT 1 FROM session_chunks ch
      WHERE ch.session_id = s.id
        AND ch.content ~ $marker$(^|\n\n)User: \s*<artifact-content-authored-by-others/>\s*The summarized conversation included Artifact content written by people other than you,$marker$
   );

-- DOWN
-- Sync watermarks are caches. The next successful sync restores their values.
SELECT 1;
