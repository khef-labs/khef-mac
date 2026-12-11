-- UP

INSERT INTO settings (key, value, description, value_type)
VALUES ('layout.colorMode', 'system', 'Color mode for the Khef interface', 'string')
ON CONFLICT (key) DO NOTHING;

-- DOWN

DELETE FROM settings WHERE key = 'layout.colorMode';
