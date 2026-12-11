-- UP
CREATE TABLE browser.tabs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  machine text NOT NULL,
  instance text NOT NULL,
  tab_id text NOT NULL,
  first_seen timestamptz NOT NULL,
  last_seen timestamptz NOT NULL,
  UNIQUE (machine, instance, tab_id)
);

-- A capture references the exact title, URL and window layout it saw. Reuse
-- that state across captures, including when a tab returns to an earlier URL.
CREATE TABLE browser.tab_states (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tab_key bigint NOT NULL REFERENCES browser.tabs,
  details jsonb NOT NULL
);
CREATE INDEX tab_states_by_tab ON browser.tab_states(tab_key);
ALTER TABLE browser.tab_captures ADD COLUMN state_ids bigint[] NOT NULL DEFAULT '{}';

CREATE FUNCTION browser.record_tabs(c browser.tab_captures, items jsonb)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF jsonb_array_length(items) = 0 THEN RETURN; END IF;
  -- Serialize manual and scheduled writers for this machine. Lookups below
  -- then see committed states even if another capture finished concurrently.
  PERFORM pg_advisory_xact_lock(hashtextextended('browser.tabs:' || c.machine, 0));
  INSERT INTO browser.tabs(machine, instance, tab_id, first_seen, last_seen)
  SELECT c.machine, c.instance, item->>'tab_id', c.observed_at, c.observed_at
  FROM jsonb_array_elements(items) item
  ON CONFLICT (machine, instance, tab_id) DO UPDATE
    SET first_seen = least(browser.tabs.first_seen, excluded.first_seen),
        last_seen = greatest(browser.tabs.last_seen, excluded.last_seen);

  INSERT INTO browser.tab_states(tab_key, details)
  SELECT t.id, item - 'tab_id'
  FROM jsonb_array_elements(items) item
  JOIN browser.tabs t ON (t.machine,t.instance,t.tab_id) = (c.machine,c.instance,item->>'tab_id')
  WHERE NOT EXISTS (SELECT FROM browser.tab_states s WHERE s.tab_key=t.id AND s.details=item - 'tab_id');

  UPDATE browser.tab_captures SET state_ids = ARRAY(
    SELECT s.id FROM jsonb_array_elements(items) WITH ORDINALITY AS input(item,pos)
    JOIN browser.tabs t ON (t.machine,t.instance,t.tab_id) = (c.machine,c.instance,item->>'tab_id')
    JOIN browser.tab_states s ON s.tab_key=t.id AND s.details=item - 'tab_id'
    ORDER BY pos
  ) WHERE id=c.id;
END;
$$;

SELECT browser.record_tabs(c, (
  SELECT coalesce(jsonb_agg(to_jsonb(o) - 'capture_id' ORDER BY window_position,tab_position),'[]')
  FROM browser.tab_observations o WHERE o.capture_id=c.id
)) FROM browser.tab_captures c;

-- Keep the original read contract and verify the backfill before retiring it.
ALTER TABLE browser.tab_observations RENAME TO legacy_tab_observations;
CREATE VIEW browser.tab_observations AS
SELECT c.id AS capture_id, t.tab_id, s.details->>'window_id' AS window_id,
  (s.details->>'window_position')::integer AS window_position,
  (s.details->>'tab_position')::integer AS tab_position,
  s.details->>'title' AS title, s.details->>'url' AS url, s.details->>'host' AS host
FROM browser.tab_captures c CROSS JOIN LATERAL unnest(c.state_ids) state_id
JOIN browser.tab_states s ON s.id=state_id JOIN browser.tabs t ON t.id=s.tab_key;

DO $$ BEGIN
  IF EXISTS ((TABLE browser.legacy_tab_observations EXCEPT ALL TABLE browser.tab_observations)
    UNION ALL (TABLE browser.tab_observations EXCEPT ALL TABLE browser.legacy_tab_observations)) THEN
    RAISE EXCEPTION 'Browser tab backfill did not preserve observations';
  END IF;
END $$;
DROP TABLE browser.legacy_tab_observations;

-- DOWN
CREATE TABLE browser.restored_observations AS TABLE browser.tab_observations;
ALTER TABLE browser.restored_observations ADD PRIMARY KEY(capture_id,tab_id),
  ADD FOREIGN KEY(capture_id) REFERENCES browser.tab_captures ON DELETE CASCADE,
  ALTER window_id SET NOT NULL, ALTER window_position SET NOT NULL, ALTER tab_position SET NOT NULL,
  ALTER title SET NOT NULL, ALTER url SET NOT NULL, ALTER host SET NOT NULL;
DROP VIEW browser.tab_observations;
ALTER TABLE browser.restored_observations RENAME TO tab_observations;
DROP FUNCTION browser.record_tabs(browser.tab_captures,jsonb);
ALTER TABLE browser.tab_captures DROP COLUMN state_ids;
DROP TABLE browser.tab_states;
DROP TABLE browser.tabs;
