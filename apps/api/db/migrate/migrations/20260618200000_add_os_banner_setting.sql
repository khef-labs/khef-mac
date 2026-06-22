-- Migration: add the server-side OS banner setting.
-- Created: 2026-06-18
--
-- notifications.desktop.os_banner gates server-side native OS notifications.
-- Delivery is terminal-notifier (primary, clean banner) with an iTerm OSC 9
-- fallback when a session tty is available — see apps/api/src/services/os-notify.ts.
-- Unlike the browser Notification mirror, this is independent of any open khef
-- tab. Default ON. Safe: it posts an OS banner / terminal output, never writes
-- to a session pane or the transcript.

-- UP
INSERT INTO settings (key, value, value_type, description)
VALUES ('notifications.desktop.os_banner', 'true', 'boolean',
        'Server-side native macOS notification banners. Fires from the API for opted-in advisories and kdag jobs (independent of any open khef browser tab). macOS-only; no effect on other platforms or on in-app notifications.')
  ON CONFLICT (key) DO NOTHING;

-- DOWN
DELETE FROM settings WHERE key = 'notifications.desktop.os_banner';
