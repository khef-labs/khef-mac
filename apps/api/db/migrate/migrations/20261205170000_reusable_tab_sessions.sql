-- UP
CREATE TABLE browser.saved_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK(kind IN ('parked','custom')),
  machine text NOT NULL,
  name text NOT NULL DEFAULT '' CHECK(length(name)<=160),
  notes text NOT NULL DEFAULT '' CHECK(length(notes)<=10000),
  labels text[] NOT NULL DEFAULT '{}',
  source_batch_id uuid UNIQUE REFERENCES browser.parking_batches ON DELETE SET NULL,
  copied_from_id uuid REFERENCES browser.saved_sessions ON DELETE SET NULL,
  kept_count integer NOT NULL DEFAULT 0 CHECK(kept_count>=0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE TABLE browser.session_windows (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES browser.saved_sessions ON DELETE CASCADE,
  source_window_id bigint,
  name text NOT NULL DEFAULT '' CHECK(length(name)<=160),
  position integer NOT NULL CHECK(position>0),
  UNIQUE(session_id,source_window_id)
);
CREATE INDEX session_windows_order ON browser.session_windows(session_id,position,id);
CREATE TABLE browser.session_tabs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  window_id bigint NOT NULL REFERENCES browser.session_windows ON DELETE CASCADE,
  state_id bigint NOT NULL REFERENCES browser.tab_states,
  page_id bigint NOT NULL REFERENCES browser.pages,
  url text NOT NULL,
  title text NOT NULL,
  position integer NOT NULL CHECK(position>0),
  removed_at timestamptz,
  UNIQUE(window_id,state_id)
);
CREATE INDEX session_tabs_order ON browser.session_tabs(window_id,position,id) WHERE removed_at IS NULL;
CREATE TABLE browser.session_kept_tabs (
  session_id uuid NOT NULL REFERENCES browser.saved_sessions ON DELETE CASCADE,
  state_id bigint NOT NULL REFERENCES browser.tab_states,
  page_id bigint NOT NULL REFERENCES browser.pages,
  original_window_id text NOT NULL,
  window_position integer NOT NULL,
  tab_position integer NOT NULL,
  url text NOT NULL,
  title text NOT NULL,
  reason text NOT NULL,
  PRIMARY KEY(session_id,state_id)
);
ALTER TABLE browser.parking_batches
  ADD COLUMN session_name text NOT NULL DEFAULT '' CHECK(length(session_name)<=160),
  ADD COLUMN session_labels text[] NOT NULL DEFAULT '{}',
  ADD COLUMN session_collection_id bigint REFERENCES browser.topics ON DELETE SET NULL,
  ADD COLUMN saved_session_id uuid REFERENCES browser.saved_sessions,
  ADD COLUMN restore_mode text NOT NULL DEFAULT 'new_windows' CHECK(restore_mode IN ('new_windows','current_window')),
  ADD COLUMN restore_scope text NOT NULL DEFAULT 'all',
  ADD COLUMN restore_request_id uuid UNIQUE;
ALTER TABLE browser.parking_items ADD COLUMN session_saved boolean NOT NULL DEFAULT false;

-- Preserve immutable per-tab addresses; never read a page's latest URL to restore.
CREATE FUNCTION browser.snapshot_parked_session(batch uuid, selected_window bigint DEFAULT NULL, selected_state bigint DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $$
DECLARE sid uuid; fresh boolean;
BEGIN
  IF NOT EXISTS (SELECT FROM browser.parking_batches b JOIN browser.parking_windows w ON w.batch_id=b.id
    JOIN browser.parking_items i ON i.parking_window_id=w.id
    WHERE b.id=batch AND b.purpose='parking' AND i.status IN ('closed','restoring','restored')
      AND coalesce(i.keep_reason,'') NOT IN ('obsolete-placeholder','placeholder-kept')
      AND (selected_window IS NULL OR w.id=selected_window) AND (selected_state IS NULL OR i.original_state_id=selected_state))
      AND NOT EXISTS(SELECT FROM browser.saved_sessions WHERE source_batch_id=batch) THEN RETURN; END IF;
  SELECT NOT EXISTS(SELECT FROM browser.saved_sessions WHERE source_batch_id=batch) INTO fresh;
  INSERT INTO browser.saved_sessions(kind,machine,name,labels,source_batch_id,created_at)
    SELECT 'parked',machine,session_name,session_labels,id,created_at FROM browser.parking_batches WHERE id=batch AND purpose='parking'
    ON CONFLICT(source_batch_id) DO NOTHING;
  SELECT id INTO sid FROM browser.saved_sessions WHERE source_batch_id=batch;
  IF sid IS NULL THEN RETURN; END IF;
  INSERT INTO browser.session_windows(session_id,source_window_id,position)
    SELECT sid,w.id,w.original_position FROM browser.parking_windows w WHERE w.batch_id=batch AND (selected_window IS NULL OR w.id=selected_window)
      AND EXISTS(SELECT FROM browser.parking_items i WHERE i.parking_window_id=w.id AND i.status IN ('closed','restoring','restored') AND coalesce(i.keep_reason,'') NOT IN ('obsolete-placeholder','placeholder-kept'))
    ON CONFLICT(session_id,source_window_id) DO NOTHING;
  INSERT INTO browser.session_tabs(window_id,state_id,page_id,url,title,position)
    SELECT sw.id,s.id,s.page_id,s.exact_url,s.title_at_capture,coalesce(i.restore_position,s.tab_position)
    FROM browser.parking_windows w JOIN browser.parking_items i ON i.parking_window_id=w.id
    JOIN browser.tab_states s ON s.id=i.original_state_id
    JOIN browser.session_windows sw ON sw.session_id=sid AND sw.source_window_id=w.id
    WHERE w.batch_id=batch AND (selected_window IS NULL OR w.id=selected_window)
      AND (selected_state IS NULL OR i.original_state_id=selected_state) AND NOT i.session_saved AND i.status IN ('closed','restoring','restored')
      AND coalesce(i.keep_reason,'') NOT IN ('obsolete-placeholder','placeholder-kept')
    ON CONFLICT(window_id,state_id) DO NOTHING;
  PERFORM pg_advisory_xact_lock(hashtextextended('browser.topic-tree',0));
  INSERT INTO browser.page_topics(page_id,topic_id,position)
    SELECT s.page_id,b.session_collection_id,coalesce((SELECT max(entry.position)+1 FROM (
      SELECT pt.position FROM browser.page_topics pt WHERE pt.topic_id=b.session_collection_id
      UNION ALL SELECT t.position FROM browser.topics t WHERE t.parent_id=b.session_collection_id
    ) entry),0)
    FROM browser.parking_batches b JOIN browser.parking_windows w ON w.batch_id=b.id
    JOIN browser.parking_items i ON i.parking_window_id=w.id JOIN browser.tab_states s ON s.id=i.original_state_id
    WHERE b.id=batch AND b.session_collection_id IS NOT NULL AND NOT i.session_saved AND browser.page_visible(s.page_id,b.machine)
      AND i.status IN ('closed','restoring','restored') AND coalesce(i.keep_reason,'') NOT IN ('obsolete-placeholder','placeholder-kept')
      AND (selected_window IS NULL OR w.id=selected_window) AND (selected_state IS NULL OR i.original_state_id=selected_state)
    ON CONFLICT DO NOTHING;
  UPDATE browser.parking_items i SET session_saved=true FROM browser.parking_windows w
    WHERE w.id=i.parking_window_id AND w.batch_id=batch AND (selected_window IS NULL OR w.id=selected_window)
      AND (selected_state IS NULL OR i.original_state_id=selected_state) AND i.status IN ('closed','restoring','restored');
  INSERT INTO browser.session_kept_tabs(session_id,state_id,page_id,original_window_id,window_position,tab_position,url,title,reason)
    SELECT sid,s.id,s.page_id,w.original_window_id,w.original_position,s.tab_position,s.exact_url,s.title_at_capture,i.keep_reason
    FROM browser.parking_windows w JOIN browser.parking_items i ON i.parking_window_id=w.id
    JOIN browser.tab_states s ON s.id=i.original_state_id WHERE w.batch_id=batch AND i.status='kept' AND (fresh OR selected_state IS NULL OR i.original_state_id=selected_state)
    ON CONFLICT(session_id,state_id) DO NOTHING;
END $$;
-- Snapshot in the same transaction as the durable close outcome, before pruning.
CREATE FUNCTION browser.snapshot_parked_item() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status='kept' AND NOT EXISTS(SELECT FROM browser.saved_sessions ss JOIN browser.parking_windows w ON w.batch_id=ss.source_batch_id WHERE w.id=NEW.parking_window_id) THEN RETURN NULL; END IF;
  PERFORM browser.snapshot_parked_session((SELECT batch_id FROM browser.parking_windows WHERE id=NEW.parking_window_id), NEW.parking_window_id, NEW.original_state_id);
  RETURN NULL;
END $$;
CREATE TRIGGER snapshot_parked_item AFTER UPDATE OF status ON browser.parking_items
  FOR EACH ROW WHEN (NEW.status IN ('closed','restoring','restored','kept') AND NOT NEW.session_saved AND NEW.status IS DISTINCT FROM OLD.status) EXECUTE FUNCTION browser.snapshot_parked_item();
SELECT browser.snapshot_parked_session(id) FROM browser.parking_batches WHERE purpose='parking';

-- Retain restore attempts for reusable sessions, including idempotency keys and snapshots.
CREATE OR REPLACE FUNCTION browser.trim_completed_batches() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('browser.parking:' || NEW.machine, 0));
  DELETE FROM browser.parking_batches WHERE id IN (
    SELECT id FROM browser.parking_batches WHERE machine=NEW.machine AND finished_at IS NOT NULL AND saved_session_id IS NULL
    ORDER BY finished_at DESC, created_at DESC, id DESC OFFSET 10
  );
  RETURN NULL;
END $$;

-- DOWN
DROP TRIGGER snapshot_parked_item ON browser.parking_items;
DROP FUNCTION browser.snapshot_parked_item();
DROP FUNCTION browser.snapshot_parked_session(uuid,bigint,bigint);
ALTER TABLE browser.parking_items DROP COLUMN session_saved;
ALTER TABLE browser.parking_batches DROP COLUMN session_name,DROP COLUMN session_labels,DROP COLUMN session_collection_id,DROP COLUMN saved_session_id,DROP COLUMN restore_request_id,DROP COLUMN restore_mode,DROP COLUMN restore_scope;
DROP TABLE browser.session_kept_tabs,browser.session_tabs,browser.session_windows,browser.saved_sessions;
CREATE OR REPLACE FUNCTION browser.trim_completed_batches() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('browser.parking:' || NEW.machine, 0));
  DELETE FROM browser.parking_batches WHERE id IN (
    SELECT id FROM browser.parking_batches WHERE machine=NEW.machine AND finished_at IS NOT NULL
    ORDER BY finished_at DESC, created_at DESC, id DESC OFFSET 10
  );
  RETURN NULL;
END $$;
