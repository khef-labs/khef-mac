-- UP
-- Classify at write time as well as at drain time: a parent may change before
-- the first index pass, including while historical registration is unfinished.
CREATE OR REPLACE FUNCTION reset_url_chunk_projection() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' THEN
    IF OLD.content IS NOT DISTINCT FROM NEW.content AND OLD.memory_id IS NOT DISTINCT FROM NEW.memory_id THEN
      RETURN NEW;
    END IF;
  END IF;
  UPDATE url_index_documents SET is_projection=EXISTS (
    SELECT 1 FROM memories m WHERE m.id=NEW.memory_id
      AND coalesce(NEW.content,'')<>'' AND position(NEW.content IN m.content)>0
  ) WHERE memory_chunk_id=NEW.id;
  RETURN NEW;
END $$;
DROP TRIGGER memory_chunk_url_projection_reset ON memory_chunks;
CREATE TRIGGER memory_chunk_url_projection_reset AFTER INSERT OR UPDATE OF content,memory_id ON memory_chunks
  FOR EACH ROW EXECUTE FUNCTION reset_url_chunk_projection();

CREATE OR REPLACE FUNCTION invalidate_url_memory_projections() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Creates a dirty document even for a historical, still-unregistered chunk.
  UPDATE memory_chunks SET content=content WHERE memory_id=NEW.id;
  UPDATE url_index_documents d SET is_projection=true
    FROM memory_chunks mc WHERE d.memory_chunk_id=mc.id AND mc.memory_id=NEW.id
      AND coalesce(mc.content,'')<>'' AND position(mc.content IN OLD.content)>0;
  RETURN NEW;
END $$;

-- DOWN
CREATE OR REPLACE FUNCTION invalidate_url_memory_projections() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE memory_chunks SET content=content WHERE memory_id=NEW.id;
  RETURN NEW;
END $$;
DROP TRIGGER memory_chunk_url_projection_reset ON memory_chunks;
CREATE TRIGGER memory_chunk_url_projection_reset AFTER UPDATE OF content,memory_id ON memory_chunks
  FOR EACH ROW WHEN (OLD.content IS DISTINCT FROM NEW.content OR OLD.memory_id IS DISTINCT FROM NEW.memory_id)
  EXECUTE FUNCTION reset_url_chunk_projection();
CREATE OR REPLACE FUNCTION reset_url_chunk_projection() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE url_index_documents SET is_projection=false WHERE memory_chunk_id=NEW.id;
  RETURN NEW;
END $$;
