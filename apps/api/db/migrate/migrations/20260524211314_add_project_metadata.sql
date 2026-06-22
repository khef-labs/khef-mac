-- Migration: Add project_metadata table and project-entity content-style fields
-- Mirrors memory_metadata so projects can hold key/value metadata that
-- the renderer cascades into per-memory styling defaults.

-- UP

-- Step 1: project_metadata table (values per project, keyed by metadata field)
CREATE TABLE IF NOT EXISTS project_metadata (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  metadata_id UUID NOT NULL REFERENCES metadata(id) ON DELETE CASCADE,
  value TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(project_id, metadata_id)
);

CREATE INDEX IF NOT EXISTS idx_project_metadata_project_id ON project_metadata(project_id);

-- Step 2: Register project-entity content styling fields. These mirror the
-- per-memory keys added in 20260524201333_add_content_style_metadata.sql, plus
-- a project-level export-image-theme so the diagram theme can also cascade.
INSERT INTO metadata (entity_type, field, description, value_type, default_value) VALUES
  ('project', 'content.theme', 'Default doc styling theme for this project (default|sunrise|oceanic|forest|synthwave|sepia)', 'string', NULL),
  ('project', 'content.code_theme', 'Default syntax theme for code blocks (github|dracula|monokai|solarized|nord|tokyo|pastel)', 'string', NULL),
  ('project', 'content.code_chrome', 'Default chrome variant for code blocks (plain|bar|stripe|glow)', 'string', NULL),
  ('project', 'export-image-theme', 'Default theme for diagram images (neutral|light|dark|forest|ocean)', 'string', NULL)
ON CONFLICT (entity_type, field) DO NOTHING;

-- DOWN
DELETE FROM metadata WHERE entity_type = 'project' AND field IN ('content.theme', 'content.code_theme', 'content.code_chrome', 'export-image-theme');
DROP INDEX IF EXISTS idx_project_metadata_project_id;
DROP TABLE IF EXISTS project_metadata;
