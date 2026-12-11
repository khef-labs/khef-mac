-- UP
-- Roger authorized discarding ONLY the Tabs prototype, including its outstanding
-- parking batch. Keep preceding migrations intact for existing/fresh installs.
SELECT pg_advisory_xact_lock(hashtextextended('khef:install-pg-trgm',0));
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;
DROP FUNCTION IF EXISTS browser.record_tabs(browser.tab_captures,jsonb);
DROP VIEW IF EXISTS browser.tab_observations;
DROP TABLE IF EXISTS browser.tab_parking;
DROP TABLE IF EXISTS browser.tab_states;
DROP TABLE IF EXISTS browser.tabs;
DROP TABLE IF EXISTS browser.tab_captures;

CREATE TABLE browser.pages (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  identity_url text NOT NULL,
  identity_hash bytea NOT NULL UNIQUE CHECK(identity_hash=sha256(convert_to(identity_url,'UTF8'))),
  host text NOT NULL,
  latest_title text NOT NULL,
  title_observed_at timestamptz NOT NULL
);
CREATE TABLE browser.tabs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  machine text NOT NULL,
  chrome_launch text NOT NULL,
  chrome_tab_id text NOT NULL,
  first_seen timestamptz NOT NULL,
  last_seen timestamptz NOT NULL,
  UNIQUE(machine,chrome_launch,chrome_tab_id)
);
CREATE TABLE browser.tab_states (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tab_id bigint NOT NULL REFERENCES browser.tabs,
  page_id bigint NOT NULL REFERENCES browser.pages,
  exact_url text NOT NULL,
  title_at_capture text NOT NULL,
  chrome_window_id text NOT NULL,
  window_position integer NOT NULL CHECK(window_position > 0),
  tab_position integer NOT NULL CHECK(tab_position > 0),
  state_hash bytea NOT NULL,
  UNIQUE(tab_id,state_hash)
);
CREATE INDEX tab_states_page ON browser.tab_states(page_id);
CREATE TABLE browser.captures (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  machine text NOT NULL,
  observed_at timestamptz NOT NULL,
  chrome_launch text,
  front_window_id text,
  source text NOT NULL CHECK(source IN ('manual','scheduled','parking')),
  outcome text NOT NULL CHECK(outcome IN ('ok','closed','denied','error')),
  message text,
  -- Each actual attempt is historical evidence, including retries of one job.
  -- A job ID is therefore indexed, not unique across capture attempts.
  job_id uuid,
  CHECK(outcome <> 'ok' OR chrome_launch IS NOT NULL)
);
CREATE INDEX captures_machine_time ON browser.captures(machine,observed_at,id);
CREATE INDEX captures_job ON browser.captures(job_id) WHERE job_id IS NOT NULL;
CREATE UNIQUE INDEX captures_one_success_per_job ON browser.captures(job_id) WHERE outcome IN ('ok','closed') AND job_id IS NOT NULL;
CREATE TABLE browser.capture_items (
  capture_id uuid NOT NULL REFERENCES browser.captures ON DELETE CASCADE,
  state_id bigint NOT NULL REFERENCES browser.tab_states,
  selected_in_window boolean NOT NULL,
  PRIMARY KEY(capture_id,state_id)
);
CREATE INDEX capture_items_state ON browser.capture_items(state_id,capture_id);

CREATE TABLE browser.topics (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  parent_id bigint REFERENCES browser.topics ON DELETE RESTRICT CHECK(parent_id IS DISTINCT FROM id),
  name text NOT NULL CHECK(name=trim(name) AND length(name) BETWEEN 1 AND 120),
  position integer NOT NULL DEFAULT 0 CHECK(position >= 0)
);
CREATE UNIQUE INDEX topics_sibling_names ON browser.topics(coalesce(parent_id,0),lower(name));
CREATE INDEX topics_sibling_order ON browser.topics(parent_id,position,id);
CREATE FUNCTION browser.check_topic_tree() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Serialize tree changes: two simultaneous reparentings must not form a cycle.
  PERFORM pg_advisory_xact_lock(hashtextextended('browser.topic-tree',0));
  IF NEW.parent_id IS NOT NULL AND EXISTS (
    WITH RECURSIVE ancestors AS (
      SELECT id,parent_id FROM browser.topics WHERE id=NEW.parent_id
      UNION SELECT t.id,t.parent_id FROM browser.topics t JOIN ancestors a ON t.id=a.parent_id
    ) SELECT FROM ancestors WHERE id=NEW.id
  ) THEN RAISE EXCEPTION 'A topic cannot contain itself' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER topics_acyclic BEFORE INSERT OR UPDATE OF parent_id ON browser.topics
  FOR EACH ROW EXECUTE FUNCTION browser.check_topic_tree();
CREATE TABLE browser.page_topics (
  page_id bigint NOT NULL REFERENCES browser.pages ON DELETE CASCADE,
  topic_id bigint NOT NULL REFERENCES browser.topics ON DELETE CASCADE,
  position integer NOT NULL DEFAULT 0 CHECK(position >= 0),
  PRIMARY KEY(page_id,topic_id)
);
CREATE INDEX page_topics_topic_order ON browser.page_topics(topic_id,position,page_id);

CREATE TABLE browser.parking_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  machine text NOT NULL,
  phase text NOT NULL CHECK(phase IN ('preview','parking','parked','restoring','paused','stopped','restored','discarded')),
  purpose text NOT NULL DEFAULT 'parking' CHECK(purpose IN ('parking','open-topic')),
  pause_reason text,
  pause_requested_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  CHECK((phase IN ('restored','discarded')) = (finished_at IS NOT NULL))
);
CREATE UNIQUE INDEX parking_one_active_machine ON browser.parking_batches(machine) WHERE finished_at IS NULL;
CREATE TABLE browser.parking_windows (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  batch_id uuid NOT NULL REFERENCES browser.parking_batches ON DELETE CASCADE,
  original_window_id text NOT NULL,
  original_position integer NOT NULL CHECK(original_position > 0),
  restore_launch text,
  restore_window_id text,
  recreated boolean NOT NULL DEFAULT false,
  allocation_started_at timestamptz,
  allocation_launch text,
  allocation_windows text[],
  UNIQUE(batch_id,original_window_id),
  CHECK((restore_launch IS NULL) = (restore_window_id IS NULL))
);
CREATE INDEX parking_windows_batch ON browser.parking_windows(batch_id,original_position,id);
CREATE TABLE browser.parking_items (
  parking_window_id bigint NOT NULL REFERENCES browser.parking_windows ON DELETE CASCADE,
  original_state_id bigint NOT NULL REFERENCES browser.tab_states,
  status text NOT NULL CHECK(status IN ('ready','closing','closed','kept','restoring','restored','discarded')),
  keep_reason text,
  restore_tab_id text,
  verified_url text,
  last_error_code text,
  attempt_count integer NOT NULL DEFAULT 0 CHECK(attempt_count >= 0),
  restore_position integer CHECK(restore_position > 0),
  PRIMARY KEY(parking_window_id,original_state_id),
  CHECK(status <> 'kept' OR keep_reason IS NOT NULL)
);

CREATE INDEX pages_identity_search ON browser.pages USING gin(identity_url gin_trgm_ops);
CREATE INDEX pages_title_search ON browser.pages USING gin(latest_title gin_trgm_ops);
CREATE INDEX states_url_search ON browser.tab_states USING gin(exact_url gin_trgm_ops);
CREATE INDEX states_title_search ON browser.tab_states USING gin(title_at_capture gin_trgm_ops);
CREATE INDEX topics_name_search ON browser.topics USING gin(name gin_trgm_ops);

-- DOWN
-- Prototype data was intentionally reset; its old contents cannot be recovered.
DROP TABLE browser.parking_items,browser.parking_windows,browser.parking_batches;
DROP TABLE browser.page_topics,browser.topics;
DROP FUNCTION browser.check_topic_tree();
DROP TABLE browser.capture_items,browser.captures,browser.tab_states,browser.tabs,browser.pages;
CREATE TABLE browser.tabs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, machine text NOT NULL,
  instance text NOT NULL, tab_id text NOT NULL, first_seen timestamptz NOT NULL,
  last_seen timestamptz NOT NULL, UNIQUE(machine,instance,tab_id)
);
CREATE TABLE browser.tab_states (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tab_key bigint NOT NULL REFERENCES browser.tabs, details jsonb NOT NULL
);
CREATE INDEX tab_states_by_tab ON browser.tab_states(tab_key);
CREATE TABLE browser.tab_captures (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), observed_at timestamptz NOT NULL,
  machine text NOT NULL, instance text, source text NOT NULL CHECK(source IN ('manual','scheduled')),
  job_id uuid UNIQUE, outcome text NOT NULL CHECK(outcome IN ('ok','closed','error')), message text,
  state_ids bigint[] NOT NULL DEFAULT '{}'
);
CREATE INDEX tab_captures_time ON browser.tab_captures(observed_at);
CREATE VIEW browser.tab_observations AS SELECT c.id AS capture_id,t.tab_id,
  s.details->>'window_id' AS window_id,(s.details->>'window_position')::integer AS window_position,
  (s.details->>'tab_position')::integer AS tab_position,s.details->>'title' AS title,
  s.details->>'url' AS url,s.details->>'host' AS host
  FROM browser.tab_captures c CROSS JOIN LATERAL unnest(c.state_ids) state_id
  JOIN browser.tab_states s ON s.id=state_id JOIN browser.tabs t ON t.id=s.tab_key;
CREATE FUNCTION browser.record_tabs(c browser.tab_captures,items jsonb) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF jsonb_array_length(items)=0 THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('browser.tabs:'||c.machine,0));
  INSERT INTO browser.tabs(machine,instance,tab_id,first_seen,last_seen)
    SELECT c.machine,c.instance,item->>'tab_id',c.observed_at,c.observed_at FROM jsonb_array_elements(items) item
    ON CONFLICT(machine,instance,tab_id) DO UPDATE SET first_seen=least(browser.tabs.first_seen,excluded.first_seen),last_seen=greatest(browser.tabs.last_seen,excluded.last_seen);
  INSERT INTO browser.tab_states(tab_key,details)
    SELECT t.id,item-'tab_id' FROM jsonb_array_elements(items) item JOIN browser.tabs t
      ON (t.machine,t.instance,t.tab_id)=(c.machine,c.instance,item->>'tab_id')
    WHERE NOT EXISTS(SELECT FROM browser.tab_states s WHERE s.tab_key=t.id AND s.details=item-'tab_id');
  UPDATE browser.tab_captures SET state_ids=ARRAY(
    SELECT s.id FROM jsonb_array_elements(items) WITH ORDINALITY input(item,pos)
    JOIN browser.tabs t ON (t.machine,t.instance,t.tab_id)=(c.machine,c.instance,item->>'tab_id')
    JOIN browser.tab_states s ON s.tab_key=t.id AND s.details=item-'tab_id' ORDER BY pos) WHERE id=c.id;
END $$;
CREATE TABLE browser.tab_parking(machine text PRIMARY KEY,id uuid NOT NULL DEFAULT gen_random_uuid(),instance text NOT NULL,phase text NOT NULL CHECK(phase IN ('preview','parking','restoring')),kept integer NOT NULL,items jsonb NOT NULL);
