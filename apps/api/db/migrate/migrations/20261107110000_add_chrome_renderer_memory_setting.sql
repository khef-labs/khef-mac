-- Migration: Add a per-renderer Chrome memory warning threshold

-- UP

INSERT INTO settings (key, value, description, value_type)
VALUES (
  'memory.chrome.renderer.warn_bytes',
  '2147483648',
  'Physical-memory threshold (bytes) for a Google Chrome renderer warning (default 2 GB)',
  'number'
)
ON CONFLICT (key) DO NOTHING;

-- DOWN

DELETE FROM settings WHERE key = 'memory.chrome.renderer.warn_bytes';
