-- UP
ALTER TABLE sessions ADD COLUMN current_model text;
ALTER TABLE sessions ADD COLUMN reasoning_effort text;

-- DOWN
ALTER TABLE sessions DROP COLUMN reasoning_effort;
ALTER TABLE sessions DROP COLUMN current_model;
