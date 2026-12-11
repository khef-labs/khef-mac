-- UP
ALTER TABLE browser.library_removals ADD COLUMN undo_token uuid;
CREATE INDEX library_removals_undo ON browser.library_removals(machine, undo_token)
  WHERE undo_token IS NOT NULL;

-- Undo can only put a page back in a collection that still exists. Keep this
-- metadata with the tombstone so replacing or undoing it discards the snapshot.
CREATE TABLE browser.removed_page_topics (
  machine text NOT NULL,
  page_id bigint NOT NULL,
  topic_id bigint NOT NULL REFERENCES browser.topics ON DELETE CASCADE,
  position integer NOT NULL,
  PRIMARY KEY (machine, page_id, topic_id),
  FOREIGN KEY (machine, page_id) REFERENCES browser.library_removals ON DELETE CASCADE
);

CREATE FUNCTION browser.page_visible(bigint,text DEFAULT NULL) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT FROM browser.tab_states s JOIN browser.capture_items ci ON ci.state_id=s.id
    JOIN browser.captures c ON c.id=ci.capture_id
    LEFT JOIN browser.library_removals r ON r.machine=c.machine AND r.page_id=s.page_id
    WHERE s.page_id=$1 AND ($2 IS NULL OR c.machine=$2) AND (r.removed_at IS NULL OR c.observed_at>r.removed_at)
  )
$$;

-- Earlier removals only hid the page in its machine's library. Apply the new
-- collection rule to those old deletions while preserving pages seen again.
DELETE FROM browser.page_topics pt
WHERE EXISTS (SELECT FROM browser.library_removals r WHERE r.page_id=pt.page_id)
  AND NOT browser.page_visible(pt.page_id);

-- A successful capture ID tracks new observations. This generation invalidates
-- already-loaded clients when folder names, memberships or tombstones change.
CREATE TABLE browser.library_catalog_revision (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  revision bigint NOT NULL DEFAULT 0
);
INSERT INTO browser.library_catalog_revision DEFAULT VALUES;
CREATE FUNCTION browser.bump_library_catalog_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE browser.library_catalog_revision SET revision=revision+1 WHERE singleton;
  RETURN NULL;
END $$;
CREATE TRIGGER library_revision_on_topics AFTER INSERT OR DELETE OR UPDATE ON browser.topics
  FOR EACH STATEMENT EXECUTE FUNCTION browser.bump_library_catalog_revision();
CREATE TRIGGER library_revision_on_membership AFTER INSERT OR DELETE OR UPDATE ON browser.page_topics
  FOR EACH STATEMENT EXECUTE FUNCTION browser.bump_library_catalog_revision();
CREATE TRIGGER library_revision_on_removal AFTER INSERT OR DELETE OR UPDATE ON browser.library_removals
  FOR EACH STATEMENT EXECUTE FUNCTION browser.bump_library_catalog_revision();

-- DOWN
DROP TRIGGER library_revision_on_topics ON browser.topics;
DROP TRIGGER library_revision_on_membership ON browser.page_topics;
DROP TRIGGER library_revision_on_removal ON browser.library_removals;
DROP FUNCTION browser.bump_library_catalog_revision();
DROP TABLE browser.library_catalog_revision;
DROP FUNCTION browser.page_visible(bigint,text);
DROP TABLE browser.removed_page_topics;
DROP INDEX browser.library_removals_undo;
ALTER TABLE browser.library_removals DROP COLUMN undo_token;
