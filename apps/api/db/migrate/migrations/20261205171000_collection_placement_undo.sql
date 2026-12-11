-- UP
-- A placement Undo targets only memberships created by that action. Rows
-- re-created by a later placement, page undo or folder move have a new identity.
ALTER TABLE browser.page_topics ADD COLUMN placement_token uuid;

-- DOWN
ALTER TABLE browser.page_topics DROP COLUMN placement_token;
