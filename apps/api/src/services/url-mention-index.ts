import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import pool from '../db/client';
import {
  extractUrlMentions,
  urlComparisonKey,
  type ExtractedUrl,
} from '../utils/url-mentions';

export const urlKeyHash = (key: string) =>
  createHash('sha256').update(key).digest('hex');
const sources = [
  {
    table: 'session_chunks',
    kind: 'session_chunk',
    column: 'session_chunk_id',
    where: 'true',
  },
  {
    table: 'memories',
    kind: 'memory_body',
    column: 'memory_id',
    where: 'true',
  },
  {
    table: 'memory_chunks',
    kind: 'memory_chunk',
    column: 'memory_chunk_id',
    where: 'true',
  },
  {
    table: 'memory_metadata',
    kind: 'memory_source',
    column: 'memory_metadata_id',
    where:
      "EXISTS (SELECT 1 FROM metadata md WHERE md.id=s.metadata_id AND md.entity_type='memory' AND md.field='external-source-url')",
  },
] as const;

/** Register historical sources without replacing newer documents. Skipped locks
 * are NOT proof of completeness: the separate committed-snapshot check is. */
export async function registerUrlSources(
  client: PoolClient,
  limit = 100,
): Promise<boolean> {
  const state = await client.query(
    'SELECT registration_complete FROM url_index_state WHERE singleton',
  );
  if (state.rows[0]?.registration_complete) return true;
  for (const source of sources) {
    await client.query(
      `INSERT INTO url_index_documents(id,kind,${source.column})
      SELECT '${source.kind}:'||s.id::text,'${source.kind}',s.id FROM ${source.table} s
      WHERE ${source.where} AND NOT EXISTS (
        SELECT 1 FROM url_index_documents d WHERE d.${source.column}=s.id)
      ORDER BY s.id LIMIT $1 FOR KEY SHARE OF s SKIP LOCKED
      ON CONFLICT DO NOTHING`,
      [limit],
    );
  }
  const missing = await client.query(
    `SELECT ${sources
      .map(
        (source) => `EXISTS (
    SELECT 1 FROM ${source.table} s WHERE ${source.where} AND NOT EXISTS (
      SELECT 1 FROM url_index_documents d WHERE d.${source.column}=s.id))`,
      )
      .join(' OR ')} AS missing`,
  );
  const complete = !missing.rows[0].missing;
  await client.query(
    'UPDATE url_index_state SET registration_complete=$1 WHERE singleton',
    [complete],
  );
  return complete;
}

/** Caller owns transaction. Only document rows are locked: never wait for a
 * source row whose AFTER trigger may itself be waiting for this document. */
export async function indexUrlDocuments(
  client: PoolClient,
  limit = 50,
): Promise<number> {
  const { rows } = await client.query(
    `SELECT d.id,d.kind,d.revision,d.is_projection,
      CASE d.kind WHEN 'session_chunk' THEN sc.content WHEN 'memory_body' THEN m.content
        WHEN 'memory_chunk' THEN mc.content ELSE mm.value END AS content,
      cm.content AS parent_content
    FROM url_index_documents d
    LEFT JOIN session_chunks sc ON sc.id=d.session_chunk_id
    LEFT JOIN memories m ON m.id=d.memory_id
    LEFT JOIN memory_chunks mc ON mc.id=d.memory_chunk_id
    LEFT JOIN memories cm ON cm.id=mc.memory_id
    LEFT JOIN memory_metadata mm ON mm.id=d.memory_metadata_id
      WHERE d.revision<>d.indexed_revision OR d.indexed_version<>1 ORDER BY d.id
    LIMIT $1 FOR UPDATE OF d SKIP LOCKED`,
    [limit],
  );
  for (const document of rows) {
    const content: string = document.content ?? '';
    const projection =
      document.kind === 'memory_chunk' &&
      (document.is_projection ||
        Boolean(content && document.parent_content?.includes(content)));
    let mentions: ExtractedUrl[];
    if (document.kind === 'memory_source') {
      const key = urlComparisonKey(content);
      const start = content.length - content.trimStart().length;
      mentions = key
        ? [
            {
              raw_url: content.trim(),
              comparison_key: key,
              start_offset: start,
              end_offset: start + content.trim().length,
              raw_ordinal: 0,
            },
          ]
        : [];
    } else if (projection) {
      // Mirrored chunks are storage projections. Parsing their clipped edges
      // could invent a shorter URL; the complete body is the authority.
      mentions = [];
    } else mentions = extractUrlMentions(content);
    await client.query('DELETE FROM url_occurrences WHERE document_id=$1', [
      document.id,
    ]);
    for (let start = 0; start < mentions.length; start += 500) {
      const params: unknown[] = [];
      const values = mentions.slice(start, start + 500).map((mention, i) => {
        const offset = params.length;
        params.push(
          document.id,
          start + i,
          mention.raw_url,
          mention.comparison_key,
          urlKeyHash(mention.comparison_key),
          mention.start_offset,
          mention.end_offset,
          mention.raw_ordinal,
          content.slice(
            Math.max(0, mention.start_offset - 100),
            mention.start_offset + 320,
          ),
        );
        return `(${Array.from({ length: 9 }, (_, j) => '$' + (offset + j + 1)).join(',')})`;
      });
      await client.query(
        `INSERT INTO url_occurrences
        (document_id,ordinal,raw_url,comparison_key,key_hash,start_offset,end_offset,raw_ordinal,excerpt)
        VALUES ${values.join(',')}`,
        params,
      );
    }
    await client.query(
      'UPDATE url_index_documents SET indexed_revision=$2,content_hash=$3,is_projection=$4,indexed_version=1 WHERE id=$1',
      [document.id, document.revision, urlKeyHash(content), projection],
    );
  }
  return rows.length;
}

export async function advanceUrlIndex(limit = 50) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout='1500ms'");
    const lock = await client.query(
      'SELECT pg_try_advisory_xact_lock(740216,1) AS owned',
    );
    if (!lock.rows[0].owned) {
      await client.query('COMMIT');
      return { registrationComplete: false, indexed: 0, pending: true };
    }
    const registrationComplete = await registerUrlSources(client, limit);
    const indexed = await indexUrlDocuments(client, limit);
    const dirty = await client.query(
      'SELECT EXISTS(SELECT 1 FROM url_index_documents WHERE revision<>indexed_revision OR indexed_version<>1) AS pending',
    );
    await client.query('COMMIT');
    return {
      registrationComplete,
      indexed,
      pending: !registrationComplete || dirty.rows[0].pending,
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
