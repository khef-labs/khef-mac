/**
 * Summary/compaction embedding service.
 * Mirrors live session_summary_snapshots and session_compactions rows into the
 * khef-sessions kvec collection as first-class documents so they are reachable
 * by semantic search (search_sessions target=summaries/compactions).
 *
 * Doc IDs: `summary:<snapshot_id>` and `compaction:<compaction_id>`.
 * Metadata: { type, session_id, project_dir, assistant_handle,
 * identity_id, identity_name }.
 *
 * The single entry point is reconcileSessionDocs — a Postgres-vs-kvec diff that
 * ingests missing/changed docs and deletes stale ones. Every write site calls it
 * fire-and-forget; a missed hook self-heals on the next reconcile or backfill.
 */

import { workerLogger } from '../lib/logger';
import pool from '../db/client';
import { getSessionsCollection } from './kvec-service';
import type { Collection } from '@khef/kvec';

const log = workerLogger.child({ component: 'summary-embeddings' });

export interface DesiredDoc {
  doc_id: string;
  content: string;
  doc_type: 'summary' | 'compaction';
  session_id: string;
  project_dir: string | null;
  assistant_handle: string | null;
  identity_id: string | null;
  identity_name: string | null;
}

export interface ReconcileResult {
  ingested: number;
  unchanged: number;
  deleted: number;
  errors: number;
}

function docMetadata(doc: DesiredDoc): Record<string, string> {
  return {
    type: doc.doc_type,
    session_id: doc.session_id,
    project_dir: doc.project_dir || '',
    assistant_handle: doc.assistant_handle || '',
    identity_id: doc.identity_id || '',
    identity_name: doc.identity_name || '',
  };
}

/**
 * Pure diff: which desired docs to ingest (all — hash dedup makes re-ingest of
 * unchanged content a no-op) and which existing doc IDs to delete because no
 * live Postgres row backs them anymore. Split out for unit testing.
 */
export function diffDocs(
  desired: Array<{ doc_id: string }>,
  existing: string[]
): { toDelete: string[] } {
  const desiredIds = new Set(desired.map(d => d.doc_id));
  return { toDelete: existing.filter(id => !desiredIds.has(id)) };
}

/**
 * Load the desired doc set from Postgres: live (non-trashed) summary snapshots
 * plus all compaction records, joined to session identity for metadata.
 * Scope to one session by DB id, or pass 'all' for a full sweep.
 */
async function loadDesiredDocs(scope: string | 'all'): Promise<DesiredDoc[]> {
  const sessionFilter = scope === 'all' ? '' : 'AND s.id = $1';
  const params = scope === 'all' ? [] : [scope];

  const rows = await pool.query<DesiredDoc>(
    `SELECT 'summary:' || sss.id AS doc_id,
            sss.content,
            'summary' AS doc_type,
            s.id::text AS session_id,
            s.project_dir,
            a.handle AS assistant_handle,
            COALESCE(explicit_identity.id, inferred_identity.id)::text AS identity_id,
            COALESCE(explicit_identity.normalized_name, inferred_identity.normalized_name) AS identity_name
       FROM session_summary_snapshots sss
       JOIN sessions s ON s.id = sss.session_id
       LEFT JOIN assistants a ON a.id = s.assistant_id
       LEFT JOIN session_identities explicit_identity ON explicit_identity.id = sss.identity_id
       LEFT JOIN LATERAL (
         SELECT si.id, si.normalized_name
           FROM session_identity_members sim
           JOIN session_identities si ON si.id = sim.identity_id
          WHERE sim.session_id = s.id
          ORDER BY CASE WHEN si.current_session_id = s.id THEN 0 ELSE 1 END, si.updated_at DESC
          LIMIT 1
       ) inferred_identity ON explicit_identity.id IS NULL
      WHERE sss.trashed_at IS NULL ${sessionFilter}
     UNION ALL
     SELECT 'compaction:' || sc.id AS doc_id,
            COALESCE(cs.content, sc.content) AS content,
            'compaction' AS doc_type,
            s.id::text AS session_id,
            s.project_dir,
            a.handle AS assistant_handle,
            COALESCE(explicit_identity.id, inferred_identity.id)::text AS identity_id,
            COALESCE(explicit_identity.normalized_name, inferred_identity.normalized_name) AS identity_name
       FROM session_compactions sc
       LEFT JOIN session_compaction_summaries cs
         ON cs.session_id = sc.session_id AND cs.event_at = sc.event_at
       JOIN sessions s ON s.id = sc.session_id
       LEFT JOIN assistants a ON a.id = s.assistant_id
       LEFT JOIN session_identities explicit_identity ON explicit_identity.id = sc.identity_id
       LEFT JOIN LATERAL (
         SELECT si.id, si.normalized_name
           FROM session_identity_members sim
           JOIN session_identities si ON si.id = sim.identity_id
          WHERE sim.session_id = s.id
          ORDER BY CASE WHEN si.current_session_id = s.id THEN 0 ELSE 1 END, si.updated_at DESC
          LIMIT 1
       ) inferred_identity ON explicit_identity.id IS NULL
      WHERE TRUE ${sessionFilter}`,
    params
  );

  return rows.rows;
}

/**
 * List existing summary:/compaction: doc IDs in the khef-sessions collection,
 * optionally scoped to one session DB id via metadata.
 */
async function loadExistingDocIds(
  collection: Collection,
  scope: string | 'all'
): Promise<string[]> {
  const sessionFilter = scope === 'all' ? '' : `AND metadata->>'session_id' = $2`;
  const params: unknown[] = [collection.id];
  if (scope !== 'all') params.push(scope);

  const rows = await pool.query<{ file_path: string }>(
    `SELECT file_path FROM kvec.tracked_files
      WHERE collection_id = $1
        AND (file_path LIKE 'summary:%' OR file_path LIKE 'compaction:%')
        ${sessionFilter}`,
    params
  );

  return rows.rows.map(r => r.file_path);
}

/**
 * Metadata keys this writer no longer emits, which must be actively removed from stored docs.
 *
 * jsonb `old || new` MERGES -- it can add and overwrite but never deletes. Combined with the
 * content-hash dedup that marks unchanged docs as `unchanged`, a retired key would otherwise
 * survive in kvec forever: the doc is never re-ingested, and the merge never drops it. The
 * `- text[]` subtraction below is what actually retires them.
 */
const RETIRED_METADATA_KEYS = ['session_db_id', 'session_file_uuid', 'db_id'];

async function refreshExistingDocMetadata(
  collectionId: string,
  docId: string,
  metadata: Record<string, string>
): Promise<void> {
  await pool.query(
     `WITH target_file AS (
       UPDATE kvec.tracked_files
          SET metadata = (COALESCE(metadata, '{}'::jsonb) - $4::text[]) || $3::jsonb,
              updated_at = NOW()
        WHERE collection_id = $1
          AND file_path = $2
        RETURNING id
     )
     UPDATE kvec.chunks
        SET metadata = (COALESCE(metadata, '{}'::jsonb) - $4::text[]) || $3::jsonb
      WHERE file_id IN (SELECT id FROM target_file)`,
    [collectionId, docId, JSON.stringify(metadata), RETIRED_METADATA_KEYS]
  );
}

/**
 * Reconcile summary/compaction docs for one session (by sessions.id) or all.
 * Ingests missing/changed content (content-hash dedup skips unchanged) and
 * deletes kvec docs whose backing Postgres row is gone or trashed.
 *
 * `collectionOverride` lets tests inject a Collection wired to a fake embedder;
 * production callers always use the shared khef-sessions collection.
 */
export async function reconcileSessionDocs(
  scope: string | 'all',
  collectionOverride?: Collection
): Promise<ReconcileResult> {
  const result: ReconcileResult = { ingested: 0, unchanged: 0, deleted: 0, errors: 0 };

  const collection = collectionOverride ?? await getSessionsCollection();
  const [desired, existing] = await Promise.all([
    loadDesiredDocs(scope),
    loadExistingDocIds(collection, scope),
  ]);

  const { toDelete } = diffDocs(desired, existing);

  for (const doc of desired) {
    try {
      const metadata = docMetadata(doc);
      const chunks = await collection.ingestContent(doc.doc_id, doc.content, {
        language: 'text',
        metadata,
      });
      if (chunks > 0) result.ingested++;
      else {
        await refreshExistingDocMetadata(collection.id, doc.doc_id, metadata);
        result.unchanged++;
      }
    } catch (err) {
      log.error({ err, docId: doc.doc_id }, 'Error ingesting summary/compaction doc');
      result.errors++;
    }
  }

  for (const docId of toDelete) {
    try {
      await collection.deleteDocument(docId);
      result.deleted++;
    } catch (err) {
      log.error({ err, docId }, 'Error deleting stale summary/compaction doc');
      result.errors++;
    }
  }

  if (result.ingested || result.deleted || result.errors) {
    log.info({ scope, ...result }, 'Summary/compaction doc reconcile complete');
  }

  return result;
}

/**
 * Fire-and-forget wrapper for write-site hooks. Embed sidecar downtime or any
 * other failure must never break the calling operation (summary job, snapshot
 * trash/restore, session sync) — errors are logged and swallowed.
 */
export function reconcileSessionDocsInBackground(scope: string | 'all'): void {
  reconcileSessionDocs(scope).catch(err => {
    log.warn({ err, scope }, 'Background summary/compaction reconcile failed');
  });
}

/**
 * Remove every kvec doc tied to the given session file UUIDs: transcript docs
 * plus summary/compaction docs. Keyed on metadata session_id (the file UUID)
 * so it works after the Postgres session rows are already gone.
 * Used by the session delete endpoints (single and bulk).
 */
export async function deleteSessionKvecDocs(
  sessionIds: string[],
  collectionOverride?: Collection
): Promise<number> {
  if (sessionIds.length === 0) return 0;

  const collection = collectionOverride ?? await getSessionsCollection();

  const rows = await pool.query<{ file_path: string }>(
    `SELECT file_path FROM kvec.tracked_files
      WHERE collection_id = $1
        AND metadata->>'session_id' = ANY($2::text[])`,
    [collection.id, sessionIds]
  );

  let deleted = 0;
  for (const row of rows.rows) {
    try {
      await collection.deleteDocument(row.file_path);
      deleted++;
    } catch (err) {
      log.error({ err, docId: row.file_path }, 'Error deleting session kvec doc');
    }
  }

  if (deleted > 0) {
    log.info({ sessions: sessionIds.length, deleted }, 'Deleted session kvec docs');
  }

  return deleted;
}

/**
 * Fire-and-forget wrapper for session delete paths.
 */
export function deleteSessionKvecDocsInBackground(sessionIds: string[]): void {
  deleteSessionKvecDocs(sessionIds).catch(err => {
    log.warn({ err, sessions: sessionIds.length }, 'Background session kvec doc cleanup failed');
  });
}
