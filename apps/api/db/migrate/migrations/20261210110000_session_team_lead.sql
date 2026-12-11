-- UP
ALTER TABLE session_teams ADD COLUMN lead_session_id varchar(100),
  ADD CONSTRAINT session_team_lead_membership_fk
    FOREIGN KEY (id, lead_session_id) REFERENCES session_team_members(team_id, session_id)
    ON DELETE SET NULL (lead_session_id);
CREATE INDEX session_teams_lead_session_idx ON session_teams(lead_session_id)
  WHERE lead_session_id IS NOT NULL;

-- DOWN
ALTER TABLE session_teams DROP COLUMN lead_session_id;
