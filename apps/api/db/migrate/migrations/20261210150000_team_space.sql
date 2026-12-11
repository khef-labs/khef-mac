-- UP
ALTER TABLE collections ALTER COLUMN project_id DROP NOT NULL;
ALTER TABLE collections ADD COLUMN team_id uuid REFERENCES session_teams(id) ON DELETE RESTRICT;
ALTER TABLE collections ADD CONSTRAINT collection_exactly_one_home CHECK(num_nonnulls(project_id,team_id)=1);
CREATE UNIQUE INDEX collections_team_handle ON collections(team_id,handle) WHERE team_id IS NOT NULL;
CREATE INDEX collections_team ON collections(team_id) WHERE team_id IS NOT NULL;

-- Declarative keys enforce same-home, one-level nesting even with concurrent
-- reparenting. The old trigger silently reassigned a child's project.
DROP TRIGGER trg_collection_project_inheritance ON collections;
DROP TRIGGER trg_collection_single_level_nesting ON collections;
ALTER TABLE collections
  ADD COLUMN home_kind text GENERATED ALWAYS AS (CASE WHEN project_id IS NOT NULL THEN 'project' ELSE 'team' END) STORED,
  ADD COLUMN home_id uuid GENERATED ALWAYS AS (coalesce(project_id,team_id)) STORED,
  ADD COLUMN is_root boolean GENERATED ALWAYS AS (parent_id IS NULL) STORED,
  ADD COLUMN parent_is_root boolean GENERATED ALWAYS AS (true) STORED,
  ADD CONSTRAINT collection_not_self_parent CHECK(parent_id IS DISTINCT FROM id),
  ADD CONSTRAINT collection_home_root_key UNIQUE(id,home_kind,home_id,is_root);
ALTER TABLE collections ADD CONSTRAINT collection_parent_same_home_root
  FOREIGN KEY(parent_id,home_kind,home_id,parent_is_root)
  REFERENCES collections(id,home_kind,home_id,is_root) ON DELETE CASCADE;

CREATE TABLE team_collection_links (
  team_id uuid NOT NULL REFERENCES session_teams(id) ON DELETE CASCADE,
  collection_id uuid NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(team_id,collection_id)
);
CREATE INDEX team_collection_links_collection ON team_collection_links(collection_id);
CREATE FUNCTION check_team_collection_link() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE owner_id uuid;
BEGIN
  SELECT team_id INTO owner_id FROM collections WHERE id=NEW.collection_id FOR SHARE;
  IF owner_id=NEW.team_id THEN
    RAISE EXCEPTION 'The owning team already includes this collection; it cannot be linked or unlinked'
      USING ERRCODE='23514',CONSTRAINT='team_collection_not_owner';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER team_collection_link_owner BEFORE INSERT OR UPDATE ON team_collection_links
  FOR EACH ROW EXECUTE FUNCTION check_team_collection_link();
CREATE FUNCTION check_collection_linked_owner() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM team_collection_links WHERE collection_id=NEW.id AND team_id=NEW.team_id) THEN
    RAISE EXCEPTION 'Unlink the destination team before changing the collection home'
      USING ERRCODE='23514',CONSTRAINT='team_collection_not_owner';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER collection_linked_owner AFTER UPDATE OF team_id ON collections
  FOR EACH ROW EXECUTE FUNCTION check_collection_linked_owner();

-- DOWN
DO $$ BEGIN
  IF EXISTS(SELECT 1 FROM collections WHERE team_id IS NOT NULL) THEN
    RAISE EXCEPTION 'Team-owned collections must be preserved or explicitly removed before rollback';
  END IF;
  IF EXISTS(SELECT 1 FROM team_collection_links) THEN
    RAISE EXCEPTION 'Explicitly unlink team collection associations before rollback';
  END IF;
END $$;
DROP TRIGGER collection_linked_owner ON collections;
DROP FUNCTION check_collection_linked_owner();
DROP TABLE team_collection_links;
DROP FUNCTION check_team_collection_link();
ALTER TABLE collections DROP CONSTRAINT collection_parent_same_home_root;
ALTER TABLE collections DROP CONSTRAINT collection_home_root_key;
ALTER TABLE collections DROP CONSTRAINT collection_not_self_parent;
ALTER TABLE collections DROP COLUMN parent_is_root,DROP COLUMN is_root,DROP COLUMN home_id,DROP COLUMN home_kind;
DROP INDEX collections_team_handle;
DROP INDEX collections_team;
ALTER TABLE collections DROP CONSTRAINT collection_exactly_one_home;
ALTER TABLE collections DROP COLUMN team_id;
ALTER TABLE collections ALTER COLUMN project_id SET NOT NULL;
CREATE TRIGGER trg_collection_project_inheritance BEFORE INSERT OR UPDATE ON collections
  FOR EACH ROW EXECUTE FUNCTION enforce_collection_project_inheritance();
CREATE TRIGGER trg_collection_single_level_nesting BEFORE INSERT OR UPDATE ON collections
  FOR EACH ROW EXECUTE FUNCTION enforce_collection_single_level_nesting();
