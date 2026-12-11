-- UP
-- Old API processes do not know this flag, so their syncs cannot accidentally
-- consume the settings backfill between migration and API restart.
ALTER TABLE sessions ADD COLUMN model_settings_synced boolean NOT NULL DEFAULT false;

-- DOWN
ALTER TABLE sessions DROP COLUMN model_settings_synced;
