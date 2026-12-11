-- UP

INSERT INTO settings (key, value, description, value_type)
VALUES ('layout.lightPalette', 'classic', 'Palette for the light Khef interface', 'string')
ON CONFLICT (key) DO NOTHING;

-- DOWN

DELETE FROM settings WHERE key = 'layout.lightPalette';
