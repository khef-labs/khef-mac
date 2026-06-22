-- Migration: Add event_at to session_compactions
-- Created: 2026-06-16T15:00:00.000Z

-- The Compactions tab on the session Summaries page labelled each row with
-- session_compactions.created_at, which is the DB insert time (DEFAULT NOW()).
-- Because the sync deletes and re-inserts these rows on every full re-parse,
-- every row was re-stamped to "now" — so all rows showed the same (today's)
-- date, which is misleading: it implies all compactions happened today.
--
-- event_at holds the actual time the /compact ran: the timestamp of the
-- continuation/compaction message in the raw JSONL. It is nullable because
-- sessions whose JSONL is no longer on disk cannot have a real event time
-- derived — those rows keep event_at NULL and the UI renders an em dash.
-- The sync populates this column from the matched message's timestamp on the
-- next re-sync; no SQL backfill is possible (the timestamp is stripped from
-- the stored chunk content and was never persisted before this column).

-- UP
ALTER TABLE session_compactions
  ADD COLUMN event_at TIMESTAMPTZ;

-- DOWN
ALTER TABLE session_compactions
  DROP COLUMN event_at;
