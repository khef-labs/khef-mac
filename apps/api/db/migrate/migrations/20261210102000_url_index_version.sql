-- UP
-- A stale API worker must not declare the current index format complete.
ALTER TABLE url_index_documents ADD COLUMN indexed_version integer NOT NULL DEFAULT 0;
-- Rebuild even hashed rows: an old worker could have retained an older hash
-- while marking a later source revision clean.
DROP INDEX url_index_documents_dirty;
CREATE INDEX url_index_documents_dirty ON url_index_documents(id)
  WHERE revision<>indexed_revision OR indexed_version<>1;
CREATE OR REPLACE FUNCTION invalidate_url_document() RETURNS trigger LANGUAGE plpgsql AS $$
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
    ON CONFLICT(id) DO UPDATE SET revision=url_index_documents.revision+1,indexed_version=0', TG_TABLE_SCHEMA,source_column)
    USING document_key,document_kind,NEW.id;
  DELETE FROM url_occurrences WHERE document_id=document_key;
  RETURN NEW;
END $$;
-- DOWN
DROP INDEX url_index_documents_dirty;
CREATE INDEX url_index_documents_dirty ON url_index_documents(id) WHERE revision<>indexed_revision;
CREATE OR REPLACE FUNCTION invalidate_url_document() RETURNS trigger LANGUAGE plpgsql AS $$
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
ALTER TABLE url_index_documents DROP COLUMN indexed_version;
