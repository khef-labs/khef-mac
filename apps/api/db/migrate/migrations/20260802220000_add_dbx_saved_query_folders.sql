-- Migration: Add folders for dbx saved queries
-- Created: 2026-08-02T22:00:00.000Z
--
-- Mirrors the kapi collection→folder→request shape for dbx: connection →
-- folder → saved query. Deliberate divergences from kapi.folders:
--   - saved_queries.folder_id is NULLABLE — folders are pure grouping (no
--     base_url semantics), so queries can live unfoldered ("Ungrouped").
--   - Deleting a folder SET NULLs its queries back to Ungrouped instead of
--     cascading — a grouping label going away must never delete saved SQL.
--   - No subfolders. kapi has them in schema but never exposed them.

-- UP

CREATE TABLE dbx.saved_query_folders (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id UUID NOT NULL REFERENCES dbx.connections(id) ON DELETE CASCADE,
  name          VARCHAR(200) NOT NULL,
  sort_order    INTEGER NOT NULL DEFAULT 0,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX idx_dbx_saved_query_folders_name_per_conn
  ON dbx.saved_query_folders(connection_id, LOWER(name));

ALTER TABLE dbx.saved_queries
  ADD COLUMN folder_id UUID REFERENCES dbx.saved_query_folders(id) ON DELETE SET NULL;

CREATE INDEX idx_dbx_saved_queries_folder ON dbx.saved_queries(folder_id);

-- DOWN

ALTER TABLE dbx.saved_queries DROP COLUMN folder_id;
DROP TABLE dbx.saved_query_folders;
