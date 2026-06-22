-- Migration: drop the desktop-notification toggle settings.
-- Created: 2026-06-18
--
-- Phase 2 originally added a khef-side master toggle
-- (notifications.desktop.enabled) plus per-kind switches
-- (notifications.desktop.kind.*) in migration 20260618180000. That model was
-- reworked before release: desktop notifications are now gated SOLELY on the
-- browser's Notification permission — no khef-side toggle, no per-kind switches.
-- Per-kind toggles don't scale (a user adding their own triggers gets new kinds
-- with no switch) and a master toggle just duplicates the browser permission.
--
-- This drops the now-unused setting rows. notifications.summary_ready.bell stays
-- (it still gates the in-app "summary ready" bell producer).

-- UP
DELETE FROM settings WHERE key IN (
  'notifications.desktop.enabled',
  'notifications.desktop.kind.session.context.advisory',
  'notifications.desktop.kind.summary-ready'
);

-- DOWN
-- Re-create the rows with their original defaults (off / on / on) so a rollback
-- to the toggle-based code finds the settings it expects.
INSERT INTO settings (key, value, value_type, description)
VALUES ('notifications.desktop.enabled', 'false', 'boolean',
        'Master toggle: mirror in-app bell notifications to native OS notifications via the browser Notification API.')
  ON CONFLICT (key) DO NOTHING;

INSERT INTO settings (key, value, value_type, description)
VALUES ('notifications.desktop.kind.session.context.advisory', 'true', 'boolean',
        'Per-kind desktop notification toggle for the "summarize before /compact" advisory.')
  ON CONFLICT (key) DO NOTHING;

INSERT INTO settings (key, value, value_type, description)
VALUES ('notifications.desktop.kind.summary-ready', 'true', 'boolean',
        'Per-kind desktop notification toggle for the "summary ready" notification.')
  ON CONFLICT (key) DO NOTHING;
