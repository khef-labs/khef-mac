-- Migration: Allow a session team to belong to multiple Khef projects.

-- UP
CREATE TABLE session_team_projects (
  team_id UUID NOT NULL REFERENCES session_teams(id) ON DELETE CASCADE,
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  PRIMARY KEY (team_id, project_id)
);

CREATE INDEX idx_session_team_projects_project ON session_team_projects(project_id);

INSERT INTO session_team_projects (team_id, project_id)
SELECT id, project_id FROM session_teams WHERE project_id IS NOT NULL;

-- Keep session_teams.project_id as the first association for older API clients.

-- DOWN
DROP TABLE IF EXISTS session_team_projects;
