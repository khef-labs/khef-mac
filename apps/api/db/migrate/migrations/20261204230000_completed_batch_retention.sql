-- UP
CREATE INDEX parking_completed_recent ON browser.parking_batches
  (machine, finished_at DESC, created_at DESC, id DESC) WHERE finished_at IS NOT NULL;

CREATE FUNCTION browser.trim_completed_batches() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('browser.parking:' || NEW.machine, 0));
  DELETE FROM browser.parking_batches WHERE id IN (
    SELECT id FROM browser.parking_batches WHERE machine=NEW.machine AND finished_at IS NOT NULL
    ORDER BY finished_at DESC, created_at DESC, id DESC OFFSET 10
  );
  RETURN NULL;
END;
$$;
CREATE TRIGGER trim_completed_batches AFTER INSERT OR UPDATE OF finished_at ON browser.parking_batches
  FOR EACH ROW WHEN (NEW.finished_at IS NOT NULL) EXECUTE FUNCTION browser.trim_completed_batches();

DELETE FROM browser.parking_batches WHERE id IN (
  SELECT id FROM (
    SELECT id, row_number() OVER (PARTITION BY machine ORDER BY finished_at DESC, created_at DESC, id DESC) AS position
    FROM browser.parking_batches WHERE finished_at IS NOT NULL
  ) ranked WHERE position > 10
);

-- DOWN
DROP TRIGGER trim_completed_batches ON browser.parking_batches;
DROP FUNCTION browser.trim_completed_batches();
DROP INDEX browser.parking_completed_recent;
