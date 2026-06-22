-- Migration: Add layout.showPageMetaFooter setting
-- Controls whether the development page meta footer toolbar is visible.

-- UP

INSERT INTO settings (key, value, description, value_type)
VALUES ('layout.showPageMetaFooter', 'true', 'Show the dev tools toolbar at the bottom of each page', 'boolean')
ON CONFLICT (key) DO NOTHING;

-- DOWN

DELETE FROM settings WHERE key = 'layout.showPageMetaFooter';
