-- UP

-- Input type that carries the SESSION CHUNK BOUNDARY a session_summary job's
-- transcript was assembled from, computed at job-CREATION (gather) time. The
-- executor reads this on completion and writes it to
-- session_summary_snapshots.chunk_count instead of re-counting session_chunks
-- at completion time.
--
-- Why this exists (Phase 0 of auto-summarize v2):
--   upsertSessionSummary used to record chunk_count by COUNT(*)-ing
--   session_chunks when the job FINISHED. But the transcript input was gathered
--   when the job was CREATED. During a multi-batch / multi-minute summary, more
--   chunks land mid-run, so the snapshot claimed coverage it never saw — which
--   poisons every predicate that reads summary.chunk_count (re-arm signal,
--   "new transcript since summary", the next incremental's start offset, UI
--   freshness). Persisting the boundary at gather time makes chunk_count mean
--   exactly "the next raw session chunk NOT represented by this summary."
--
-- Value semantics (set by prepareJob in job-request.ts):
--   full / incremental    -> chunkOffset + chunks.length (= max included index + 1)
--   consolidate, explicit -> max(selected snapshot.chunk_count)  (compactions excluded)
--   consolidate, all-src  -> max( max(live snapshot.chunk_count),
--                                  max(included compaction.chunk_index) + 1 )
--
-- Stored as an integer-as-text in job_inputs.content.
INSERT INTO kdag.input_types (key, description, format)
VALUES (
  'summary_input_chunk_count',
  'Session chunk boundary the summary transcript was gathered from, computed at job-creation time. Becomes session_summary_snapshots.chunk_count on completion. Integer-as-text.',
  'text'
)
ON CONFLICT (key) DO NOTHING;

-- DOWN
DELETE FROM kdag.input_types WHERE key = 'summary_input_chunk_count';
