-- UP
CREATE TABLE url_index_documents (
  id text PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('session_chunk','memory_body','memory_chunk','memory_source')),
  session_chunk_id uuid UNIQUE REFERENCES session_chunks(id) ON DELETE CASCADE,
  memory_id uuid UNIQUE REFERENCES memories(id) ON DELETE CASCADE,
  memory_chunk_id uuid UNIQUE REFERENCES memory_chunks(id) ON DELETE CASCADE,
  memory_metadata_id uuid UNIQUE REFERENCES memory_metadata(id) ON DELETE CASCADE,
  revision bigint NOT NULL DEFAULT 1,
  indexed_revision bigint NOT NULL DEFAULT 0,
  content_hash text,
  is_projection boolean NOT NULL DEFAULT false,
  CHECK (num_nonnulls(session_chunk_id,memory_id,memory_chunk_id,memory_metadata_id) = 1),
  CHECK ((kind='session_chunk') = (session_chunk_id IS NOT NULL)),
  CHECK ((kind='memory_body') = (memory_id IS NOT NULL)),
  CHECK ((kind='memory_chunk') = (memory_chunk_id IS NOT NULL)),
  CHECK ((kind='memory_source') = (memory_metadata_id IS NOT NULL))
);
CREATE INDEX url_index_documents_dirty ON url_index_documents(id) WHERE revision <> indexed_revision;
CREATE TABLE url_occurrences (
  document_id text NOT NULL REFERENCES url_index_documents(id) ON DELETE CASCADE,
  ordinal integer NOT NULL,
  raw_url text NOT NULL,
  comparison_key text NOT NULL,
  key_hash text NOT NULL,
  start_offset integer NOT NULL,
  end_offset integer NOT NULL,
  raw_ordinal integer NOT NULL,
  excerpt text NOT NULL,
  PRIMARY KEY(document_id,ordinal)
);
CREATE INDEX url_occurrences_lookup ON url_occurrences(key_hash,document_id);
CREATE TABLE url_index_state (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  registration_complete boolean NOT NULL DEFAULT false
);
INSERT INTO url_index_state DEFAULT VALUES;

-- A source write and invalidation commit together. A worker may read the prior
-- committed source while holding this document lock; this trigger then queues
-- the newer revision after the worker commits, without source/document deadlock.
CREATE FUNCTION invalidate_url_document() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  document_kind text := TG_ARGV[0];
  source_column text := TG_ARGV[1];
  document_key text := TG_ARGV[0] || ':' || NEW.id::text;
BEGIN
  IF document_kind='memory_source' THEN
    IF NOT EXISTS (SELECT 1 FROM metadata WHERE id=NEW.metadata_id
      AND entity_type='memory' AND field='external-source-url') THEN
      DELETE FROM url_index_documents WHERE id=document_key;
      RETURN NEW;
    END IF;
  END IF;
  EXECUTE format('INSERT INTO %I.url_index_documents(id,kind,%I) VALUES($1,$2,$3)
    ON CONFLICT(id) DO UPDATE SET revision=url_index_documents.revision+1', TG_TABLE_SCHEMA,source_column)
    USING document_key,document_kind,NEW.id;
  DELETE FROM url_occurrences WHERE document_id=document_key;
  RETURN NEW;
END $$;
CREATE TRIGGER session_url_document AFTER INSERT OR UPDATE OF content,session_id,chunk_index ON session_chunks
  FOR EACH ROW EXECUTE FUNCTION invalidate_url_document('session_chunk','session_chunk_id');
CREATE TRIGGER memory_url_document AFTER INSERT OR UPDATE OF content ON memories
  FOR EACH ROW EXECUTE FUNCTION invalidate_url_document('memory_body','memory_id');
CREATE TRIGGER memory_chunk_url_document AFTER INSERT OR UPDATE OF content,memory_id,chunk_index ON memory_chunks
  FOR EACH ROW EXECUTE FUNCTION invalidate_url_document('memory_chunk','memory_chunk_id');
CREATE TRIGGER memory_source_url_document AFTER INSERT OR UPDATE OF value,memory_id,metadata_id ON memory_metadata
  FOR EACH ROW EXECUTE FUNCTION invalidate_url_document('memory_source','memory_metadata_id');

CREATE FUNCTION invalidate_url_memory_projections() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE memory_chunks SET content=content WHERE memory_id=NEW.id;
  RETURN NEW;
END $$;
CREATE TRIGGER memory_url_projections AFTER UPDATE OF content ON memories
  FOR EACH ROW WHEN (OLD.content IS DISTINCT FROM NEW.content)
  EXECUTE FUNCTION invalidate_url_memory_projections();

CREATE FUNCTION reset_url_chunk_projection() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE url_index_documents SET is_projection=false WHERE memory_chunk_id=NEW.id;
  RETURN NEW;
END $$;
CREATE TRIGGER memory_chunk_url_projection_reset AFTER UPDATE OF content,memory_id ON memory_chunks
  FOR EACH ROW WHEN (OLD.content IS DISTINCT FROM NEW.content OR OLD.memory_id IS DISTINCT FROM NEW.memory_id)
  EXECUTE FUNCTION reset_url_chunk_projection();

-- Changing the metadata definition changes eligibility even if its values did
-- not change. Re-fire value triggers in the same transaction.
CREATE FUNCTION invalidate_url_metadata_definition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE memory_metadata SET value=value WHERE metadata_id=NEW.id;
  RETURN NEW;
END $$;
CREATE TRIGGER metadata_url_definition AFTER UPDATE OF entity_type,field ON metadata
  FOR EACH ROW WHEN (OLD.entity_type IS DISTINCT FROM NEW.entity_type OR OLD.field IS DISTINCT FROM NEW.field)
  EXECUTE FUNCTION invalidate_url_metadata_definition();

-- DOWN
DROP TRIGGER IF EXISTS memory_chunk_url_projection_reset ON memory_chunks;
DROP FUNCTION IF EXISTS reset_url_chunk_projection();
DROP TRIGGER IF EXISTS memory_url_projections ON memories;
DROP FUNCTION IF EXISTS invalidate_url_memory_projections();
DROP TRIGGER IF EXISTS metadata_url_definition ON metadata;
DROP FUNCTION IF EXISTS invalidate_url_metadata_definition();
DROP TRIGGER IF EXISTS session_url_document ON session_chunks;
DROP TRIGGER IF EXISTS memory_url_document ON memories;
DROP TRIGGER IF EXISTS memory_chunk_url_document ON memory_chunks;
DROP TRIGGER IF EXISTS memory_source_url_document ON memory_metadata;
DROP FUNCTION IF EXISTS invalidate_url_document();
DROP TABLE IF EXISTS url_occurrences;
DROP TABLE IF EXISTS url_index_documents;
DROP TABLE IF EXISTS url_index_state;
