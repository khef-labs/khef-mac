-- UP

-- One-shot backfill: for every existing consolidated snapshot, prepend a
-- `Session coverage: <ISO> – <ISO>` line at the top of its content so the
-- provenance survives Empty Trash / permanent-delete of the soft-deleted
-- source rows.
--
-- Once this migration runs, the Archived list endpoint will read the line
-- directly from `session_summary_snapshots.content` instead of joining
-- against the soft-deleted source rows. That moves the badge from a
-- transient (count, earliest, latest) derived from rows in trash to a
-- durable string baked into the consolidated summary itself.
--
-- Idempotent: skips rows that already carry a `Session coverage:` anchor
-- on the first non-empty line so re-runs (after a partial rollback, for
-- example) don't double-prepend.
--
-- Source-set definition (must match the LEFT JOIN LATERAL in
-- apps/api/src/routes/session-search.ts:1006-1012 that the UI currently
-- relies on):
--   session_summary_snapshots merged
--     WHERE merged.consolidated_into_snapshot_id = sss.id
--   → MIN(created_at) = earliest, MAX(created_at) = latest
--
-- ISO-8601 UTC format with trailing Z is what the new summarize prompts
-- will emit going forward; this backfill matches that shape so the parser
-- on the read path doesn't need a separate branch for legacy rows.

WITH coverage AS (
  SELECT
    sss.id AS snapshot_id,
    MIN(merged.created_at) AS earliest,
    MAX(merged.created_at) AS latest
  FROM session_summary_snapshots sss
  JOIN session_summary_snapshots merged
    ON merged.consolidated_into_snapshot_id = sss.id
  GROUP BY sss.id
)
UPDATE session_summary_snapshots sss
   SET content =
     'Session coverage: '
     || to_char(c.earliest AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
     || ' – '
     || to_char(c.latest   AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
     || E'\n\n'
     || sss.content
  FROM coverage c
 WHERE c.snapshot_id = sss.id
   -- Idempotency guard: only prepend when the line isn't already there.
   -- Match the literal anchor on the first non-empty line — `^` plus
   -- leading-whitespace tolerance covers both already-backfilled rows and
   -- rows the new prompts will write going forward.
   AND sss.content !~ '^\s*Session coverage:\s';

-- DOWN

-- Strip the prepended `Session coverage: <ISO> – <ISO>\n\n` block off the
-- top of any consolidated snapshot. Conservative match: only the exact
-- shape this migration writes, so a future hand-edit that legitimately
-- starts with `Session coverage:` survives the rollback.
--
-- Regex breakdown:
--   ^Session coverage:\s
--     YYYY-MM-DDTHH:MM:SSZ
--     \s–\s                  (em dash with spaces)
--     YYYY-MM-DDTHH:MM:SSZ
--     \n\n
UPDATE session_summary_snapshots
   SET content = regexp_replace(
         content,
         '^Session coverage: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z – \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z\n\n',
         '',
         ''
       )
 WHERE id IN (
   SELECT sss.id
     FROM session_summary_snapshots sss
     JOIN session_summary_snapshots merged
       ON merged.consolidated_into_snapshot_id = sss.id
 );
