-- UP
INSERT INTO settings (key, value, description, value_type)
VALUES ('sessions.assistantTabOrder', '[]', 'Order of assistant tabs on the Sessions page; the first tab is the default', 'string')
ON CONFLICT (key) DO NOTHING;

-- DOWN
DELETE FROM settings WHERE key = 'sessions.assistantTabOrder';
