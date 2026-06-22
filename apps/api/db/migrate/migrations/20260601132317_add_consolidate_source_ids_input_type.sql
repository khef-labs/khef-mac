-- UP

-- Input type that carries the explicit set of session_summary_snapshots ids
-- a consolidate job was asked to merge. When absent, the consolidate gather
-- falls back to "every live snapshot + every compaction" (the all-or-nothing
-- path). When present, the executor reads this set to scope the post-step
-- soft-delete (`trashOldSessionSnapshots`) to only the explicit selection so
-- unselected snapshots stay live in the Archived tab.
--
-- Stored as a newline-joined list of uuids in job_inputs.content.
INSERT INTO kdag.input_types (key, description, format)
VALUES (
  'consolidate_source_ids',
  'Explicit set of session_summary_snapshots ids a consolidate job was asked to merge (newline-joined uuids). When absent, the gather uses every live snapshot.',
  'text'
)
ON CONFLICT (key) DO NOTHING;

-- DOWN
DELETE FROM kdag.input_types WHERE key = 'consolidate_source_ids';
