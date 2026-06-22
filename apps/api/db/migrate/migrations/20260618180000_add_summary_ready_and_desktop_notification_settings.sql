-- Migration: settings for auto-summarize v2 Phase 2 (desktop notifications).
-- Created: 2026-06-18
--
-- Adds:
--   1. notifications.summary_ready.bell — backend gate (read by
--      getBooleanSetting in kdag-completion-notify.ts) for the new in-app bell
--      raised when a session_summary job completes. Manual summaries raised NO
--      bell before this phase (the trigger bell is trigger-only), so this is the
--      producer the "summary ready" desktop notification depends on.
--   2. notifications.desktop.enabled — master toggle for mirroring in-app bell
--      notifications to native OS notifications (browser Notification API).
--      Default FALSE: the OS mirror is opt-in and also requires the user to
--      grant Notification permission via the settings gesture.
--   3. notifications.desktop.kind.* — per-kind toggles, keyed on the stable
--      Notification.kind. Default TRUE but inert until the master toggle is on
--      AND permission is granted. Two kinds ship:
--        - session.context.advisory  (Phase 1 "summarize before /compact")
--        - summary-ready             (the new producer above)
--      Stored as 'notifications.desktop.kind.<kind>' so new kinds can be added
--      without a migration (the UI reads/writes them generically).

-- UP
INSERT INTO settings (key, value, value_type, description)
VALUES ('notifications.summary_ready.bell', 'true', 'boolean',
        'Raise an in-app bell + toast when a session_summary job completes, regardless of how it was launched (manual / trigger / etc). Prerequisite for the "summary ready" desktop notification.')
  ON CONFLICT (key) DO NOTHING;

INSERT INTO settings (key, value, value_type, description)
VALUES ('notifications.desktop.enabled', 'false', 'boolean',
        'Master toggle: mirror in-app bell notifications to native OS notifications via the browser Notification API. Off by default; also requires the user to grant Notification permission from the settings page. No effect on in-app notifications.')
  ON CONFLICT (key) DO NOTHING;

INSERT INTO settings (key, value, value_type, description)
VALUES ('notifications.desktop.kind.session.context.advisory', 'true', 'boolean',
        'Per-kind desktop notification toggle for the "summarize before /compact" advisory. Inert unless notifications.desktop.enabled is on and permission is granted.')
  ON CONFLICT (key) DO NOTHING;

INSERT INTO settings (key, value, value_type, description)
VALUES ('notifications.desktop.kind.summary-ready', 'true', 'boolean',
        'Per-kind desktop notification toggle for the "summary ready" notification. Inert unless notifications.desktop.enabled is on and permission is granted.')
  ON CONFLICT (key) DO NOTHING;

-- DOWN
DELETE FROM settings WHERE key IN (
  'notifications.summary_ready.bell',
  'notifications.desktop.enabled',
  'notifications.desktop.kind.session.context.advisory',
  'notifications.desktop.kind.summary-ready'
);
