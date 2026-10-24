-- UP
INSERT INTO settings (key, value, description, value_type) VALUES
  ('codex.models', '["gpt-6.1-sol","gpt-6-astra","gpt-6-luna"]', 'Codex model IDs offered by kdag model pickers.', 'json'),
  ('summary.codexDefaultModel', 'gpt-6.1-sol', 'Default Codex model for session summary jobs without an explicit model.', 'string')
ON CONFLICT (key) DO NOTHING;

-- DOWN
DELETE FROM settings WHERE key IN ('codex.models', 'summary.codexDefaultModel');
