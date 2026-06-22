-- Migration: Add per-memory content styling metadata fields
-- Adds three optional metadata fields the UI reads to theme rendered markdown:
--   content.theme       — doc theme (default | sunrise | oceanic | forest | synthwave | sepia)
--   content.code_theme  — code-block theme (github | dracula | monokai | solarized | nord | tokyo | pastel)
--   content.code_chrome — code-block chrome variant (plain | bar | stripe | glow)
-- All three are optional; missing values fall back to defaults in the renderer.

-- UP
INSERT INTO metadata (entity_type, field, description, value_type, default_value) VALUES
  ('memory', 'content.theme', 'Doc styling theme for rendered content (default|sunrise|oceanic|forest|synthwave|sepia)', 'string', NULL),
  ('memory', 'content.code_theme', 'Syntax theme for code blocks (github|dracula|monokai|solarized|nord|tokyo|pastel)', 'string', NULL),
  ('memory', 'content.code_chrome', 'Chrome variant for code blocks (plain|bar|stripe|glow)', 'string', NULL)
ON CONFLICT (entity_type, field) DO NOTHING;

-- DOWN
DELETE FROM metadata WHERE entity_type = 'memory' AND field IN ('content.theme', 'content.code_theme', 'content.code_chrome');
