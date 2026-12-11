import pool from '../db/client';
import { getHiddenProjectHandles } from '../utils/hidden-projects';
import { urlComparisonKey } from '../utils/url-mentions';
import { advanceUrlIndex, urlKeyHash } from './url-mention-index';
import { teamCollectionPredicate, visibleCollectionPredicate } from './collection-space';

export interface UrlSearchOptions {
  project?: string;
  projectIds?: string[];
  backends: Set<string>;
  limit: number;
  offset: number;
  excludeSessionId?: string;
  teamId?: string;
}

/** URL lookup never consults an embedder or the remote URL. Hash narrows the
 * index scan; full comparison still protects against hash collisions. */
export async function searchUrlMentions(q: string, options: UrlSearchOptions) {
  const key = urlComparisonKey(q);
  if (!key) throw new Error('Expected a complete HTTP(S) URL');
  await advanceUrlIndex();
  const hidden = await getHiddenProjectHandles();
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const params = [
      urlKeyHash(key),
      key,
      options.project ?? null,
      hidden,
      options.excludeSessionId ?? null,
      options.projectIds ?? null,
      q.trim(),
    ];
      if (options.teamId) params.push(options.teamId);
      const teamClause = options.teamId ? `AND m.id IS NOT NULL AND EXISTS(
        SELECT 1 FROM collection_memories space_cm JOIN collections c ON c.id=space_cm.collection_id
        WHERE space_cm.memory_id=m.id AND ${teamCollectionPredicate('c', '$8')} AND ${visibleCollectionPredicate('c', '$4')}
          AND ($6::uuid[] IS NULL OR c.project_id=ANY($6))
          AND ($3::text IS NULL OR EXISTS(SELECT 1 FROM projects scope_home WHERE scope_home.id=c.project_id
            AND (scope_home.id::text=$3 OR scope_home.handle=$3))))` : '';
      const backendParam = `$${params.length + 1}`;
    const eligible = `WITH eligible AS MATERIALIZED (
      SELECT o.*,d.kind,d.content_hash,sc.id AS chunk_id,sc.chunk_index,
      sc.session_id,m.id AS memory_id,
      coalesce(s.id,m.id::text) AS owner_id,
      CASE WHEN sc.id IS NOT NULL THEN 'sessions' ELSE 'memories' END AS backend,
      p.handle AS project_handle,p.display_name AS project_display_name,
      coalesce(s.name,m.title) AS title,
      coalesce(s.updated_at,m.updated_at) AS updated_at,
      a.handle AS assistant_handle
    FROM url_occurrences o JOIN url_index_documents d ON d.id=o.document_id
    LEFT JOIN session_chunks sc ON sc.id=d.session_chunk_id
    LEFT JOIN sessions s ON s.id=sc.session_id
    LEFT JOIN assistants a ON a.id=s.assistant_id
    LEFT JOIN memory_chunks mc ON mc.id=d.memory_chunk_id
    LEFT JOIN memory_metadata mm ON mm.id=d.memory_metadata_id
    LEFT JOIN memories m ON m.id=coalesce(d.memory_id,mc.memory_id,mm.memory_id)
    LEFT JOIN projects p ON p.id=coalesce(s.project_id,m.project_id)
    WHERE o.key_hash=$1 AND o.comparison_key=$2
      AND ($3::text IS NULL OR p.handle=$3 OR p.id::text=$3)
      AND (p.handle IS NULL OR NOT(p.handle=ANY($4::text[])))
      AND ($5::text IS NULL OR s.id IS NULL OR s.id<>$5)
      AND ($6::uuid[] IS NULL OR p.id=ANY($6::uuid[]))
      AND d.revision=d.indexed_revision AND d.indexed_version=1
        ${teamClause}
  )`;
    const groups: Record<string, unknown[]> = { sessions: [], memories: [] };
    const totals: Record<string, number> = { sessions: 0, memories: 0 };
    for (const backend of ['sessions', 'memories']) {
      if (!options.backends.has(backend)) continue;
      const count = await client.query(
        `${eligible} SELECT count(DISTINCT owner_id)::int AS total
        FROM eligible WHERE backend=${backendParam} AND $7::text IS NOT NULL`,
        [...params, backend],
      );
      totals[backend] = count.rows[0].total;
      const rows = await client.query(
        `${eligible}, owners AS (
        SELECT owner_id,max(updated_at) AS date,bool_or(raw_url=$7) AS exact FROM eligible WHERE backend=${backendParam}
        GROUP BY owner_id ORDER BY exact DESC,date DESC NULLS LAST,owner_id LIMIT $${params.length + 2} OFFSET $${params.length + 3})
      SELECT e.* FROM eligible e JOIN owners g ON g.owner_id=e.owner_id
        WHERE e.backend=${backendParam} ORDER BY g.exact DESC,g.date DESC NULLS LAST,e.owner_id,e.chunk_index NULLS LAST,
        e.document_id,e.ordinal`,
        [...params, backend, options.limit, options.offset],
      );
      const owners = new Map<string, any>();
      for (const row of rows.rows) {
        let owner = owners.get(row.owner_id);
        if (!owner) {
          owner = {
            id: row.owner_id,
            session_id: row.session_id ?? undefined,
            name: row.title,
            title: row.title,
            project_handle: row.project_handle,
            project_display_name: row.project_display_name,
            updated_at: row.updated_at,
            assistant_handle: row.assistant_handle,
            evidence: [],
            mentions: [],
          };
          owners.set(row.owner_id, owner);
        }
        const evidence =
          row.kind === 'session_chunk'
            ? 'Mentioned in session'
            : row.kind === 'memory_source'
              ? 'Source of memory'
              : 'Mentioned in memory';
        if (!owner.evidence.includes(evidence)) owner.evidence.push(evidence);
        const excerpt = row.excerpt;
        const query = new URLSearchParams({
          mention_revision: row.content_hash,
          mention_chunk: row.chunk_id ?? '',
          mention_offset: String(row.start_offset),
          mention_url: row.raw_url,
          mention_ordinal: String(row.raw_ordinal),
        });
        owner.mentions.push({
          raw_url: row.raw_url,
          chunk_id: row.chunk_id,
          chunk_index: row.chunk_index,
          start_offset: row.start_offset,
          end_offset: row.end_offset,
          raw_ordinal: row.raw_ordinal,
          evidence,
          excerpt,
          href: row.session_id
            ? `/sessions/${row.session_id}?${query}`
            : `/memories/${row.memory_id}`,
        });
      }
      groups[backend] = [...owners.values()];
    }
    const state = await client.query(`SELECT registration_complete,
      EXISTS(SELECT 1 FROM url_index_documents WHERE revision<>indexed_revision OR indexed_version<>1) AS dirty FROM url_index_state`);
    await client.query('COMMIT');
    return {
      ...groups,
      source_code: [],
      commits: [],
      docs: [],
      meta: {
        query: q,
        mode: 'url',
        comparison_key: key,
        backends: [...options.backends],
        errors: [],
        totals,
        offset: options.offset,
        limit: options.limit,
        indexing_pending:
          !state.rows[0]?.registration_complete ||
          state.rows[0]?.dirty === true,
      },
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
