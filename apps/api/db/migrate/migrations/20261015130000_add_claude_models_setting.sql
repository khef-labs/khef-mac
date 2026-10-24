-- UP
INSERT INTO settings (key, value, description, value_type) VALUES
  ('summary.defaultModel', 'sonnet', 'Default model for Claude Code session summary jobs when no explicit model is chosen. Blank uses Sonnet.', 'string')
ON CONFLICT (key) DO UPDATE SET value = 'sonnet', updated_at = NOW()
WHERE settings.value = '';

UPDATE settings SET description = 'Default model for Claude Code session summary jobs when no explicit model is chosen. Blank uses Sonnet.'
WHERE key = 'summary.defaultModel';

INSERT INTO settings (key, value, description, value_type) VALUES
  ('claude.models', '[]', 'Custom Claude model IDs shown in kdag and session summary model pickers.', 'json')
ON CONFLICT (key) DO NOTHING;

-- DOWN
DELETE FROM settings WHERE key = 'claude.models';
