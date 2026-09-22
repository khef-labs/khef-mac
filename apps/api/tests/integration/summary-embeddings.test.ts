import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { Client, Pool } from 'pg';
import crypto from 'crypto';
import { PgVectorStorage, Collection } from '@khef/kvec';
import type { EmbeddingProvider, Chunker, ChunkResult } from '@khef/kvec';
import { TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import {
  reconcileSessionDocs,
  deleteSessionKvecDocs,
} from '../../src/services/summary-embeddings';
import { buildSessionSearchFilters } from '../../src/services/session-embeddings';

/** Deterministic fake embedder — 4-dim vectors from char codes. */
const fakeEmbedder: EmbeddingProvider = {
  embed: async (texts: string[]) =>
    texts.map((t) => {
      const codes = Array.from(t.padEnd(4, '\0').slice(0, 4)).map(
        (c) => c.charCodeAt(0) / 256
      );
      const norm = Math.sqrt(codes.reduce((s, v) => s + v * v, 0)) || 1;
      return codes.map((v) => v / norm);
    }),
  dimensions: () => 4,
  model: () => 'test-4d',
};

/** One chunk per document. */
const singleChunker: Chunker = {
  chunk: (text: string): ChunkResult[] => [
    { content: text, index: 0, tokenCount: text.split(/\s+/).length, method: 'test' },
  ],
};

describe('Summary/compaction kvec reconcile', () => {
  let client: Client;
  let pool: Pool;
  let storage: PgVectorStorage;
  let collection: Collection;
  let sessionDbId: string;
  let sessionFileUuid: string;
  const identityNames: string[] = [];

  beforeAll(async () => {
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    pool = new Pool({ connectionString: TEST_DATABASE_URL });
    storage = new PgVectorStorage(pool);
  });

  afterAll(async () => {
    await client.end();
    await pool.end();
  });

  beforeEach(async () => {
    // Scoped cleanup: our sessions cascade to snapshots/compactions; kvec rows
    // go with the khef-sessions collection row.
    await client.query(`DELETE FROM sessions WHERE project_dir = '-sumembed-test'`);
    if (identityNames.length > 0) {
      await client.query(`DELETE FROM session_identities WHERE normalized_name = ANY($1::text[])`, [identityNames]);
      identityNames.length = 0;
    }
    await client.query(`DELETE FROM kvec.chunks`);
    await client.query(`DELETE FROM kvec.tracked_files`);
    await client.query(`DELETE FROM kvec.collections WHERE name = 'khef-sessions'`);

    // The service queries kvec.tracked_files by the collection id it is handed,
    // so the injected collection must be the khef-sessions record.
    const record = await storage.createCollection({
      name: 'khef-sessions',
      embeddingModel: 'test-4d',
      dimensions: 4,
      storeType: 'mixed',
    });
    collection = new Collection(record, storage, fakeEmbedder, singleChunker);

    // Seed a session with 2 live snapshots and 1 compaction
    const a = await client.query<{ id: string }>(
      "SELECT id FROM assistants WHERE handle = 'claude-code' LIMIT 1"
    );
    const assistantId = a.rows[0].id;
    sessionFileUuid = crypto.randomUUID();
    const session = await client.query<{ id: string }>(
      `INSERT INTO sessions (id, assistant_id, project_dir, file_path, file_size, status)
       VALUES ($1, $2, '-sumembed-test', $3, 100, 'inactive')
       RETURNING id`,
      [sessionFileUuid, assistantId, `/tmp/sumembed/${sessionFileUuid}.jsonl`]
    );
    sessionDbId = session.rows[0].id;

    const jobType = await client.query<{ id: number }>(
      "SELECT id FROM kdag.job_types WHERE key = 'session_summary'"
    );
    for (const content of ['first snapshot content', 'second snapshot content']) {
      const job = await client.query<{ id: string }>(
        `INSERT INTO kdag.jobs (job_type_id, assistant_id, requested_by) VALUES ($1, $2, 'test') RETURNING id`,
        [jobType.rows[0].id, assistantId]
      );
      const run = await client.query<{ id: string }>(
        `INSERT INTO kdag.job_runs (job_id, status) VALUES ($1, 'completed') RETURNING id`,
        [job.rows[0].id]
      );
      await client.query(
        `INSERT INTO session_summary_snapshots (session_id, job_run_id, content, chunk_count)
         VALUES ($1, $2, $3, 1)`,
        [sessionDbId, run.rows[0].id, content]
      );
    }
    await client.query(
      `INSERT INTO session_compactions (session_id, chunk_index, kind, content)
       VALUES ($1, 5, 'claude-compact', 'compaction summary content')`,
      [sessionDbId]
    );
  });

  async function trackedDocIds(): Promise<string[]> {
    const rows = await client.query<{ file_path: string }>(
      `SELECT file_path FROM kvec.tracked_files WHERE collection_id = $1 ORDER BY file_path`,
      [collection.id]
    );
    return rows.rows.map(r => r.file_path);
  }

  async function createIdentity(currentSessionDbId: string, memberDbIds: string[]): Promise<{ id: string; name: string }> {
    const name = `sumembed_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    identityNames.push(name);
    const identity = await client.query<{ id: string }>(
      `INSERT INTO session_identities (name, normalized_name, current_session_id)
       VALUES ($1, $1, $2)
       RETURNING id`,
      [name, currentSessionDbId]
    );
    for (const memberDbId of memberDbIds) {
      await client.query(
        `INSERT INTO session_identity_members (identity_id, session_id)
         VALUES ($1, $2)`,
        [identity.rows[0].id, memberDbId]
      );
    }
    return { id: identity.rows[0].id, name };
  }

  it('ingests live snapshots and compactions with session metadata', async () => {
    const result = await reconcileSessionDocs(sessionDbId, collection);
    expect(result.ingested).toBe(3);
    expect(result.errors).toBe(0);

    const docs = await trackedDocIds();
    expect(docs.filter(d => d.startsWith('summary:'))).toHaveLength(2);
    expect(docs.filter(d => d.startsWith('compaction:'))).toHaveLength(1);

    const meta = await client.query<{ metadata: Record<string, unknown> }>(
      `SELECT metadata FROM kvec.tracked_files WHERE collection_id = $1 AND file_path LIKE 'summary:%' LIMIT 1`,
      [collection.id]
    );
    expect(meta.rows[0].metadata).toMatchObject({
      type: 'summary',
      session_id: sessionFileUuid,
      project_dir: '-sumembed-test',
      assistant_handle: 'claude-code',
    });
    // The retired aliases must be gone from stored metadata, not merely absent from new
    // writes -- jsonb merge cannot delete, so this is what proves the subtraction works.
    expect(meta.rows[0].metadata).not.toHaveProperty('session_db_id');
    expect(meta.rows[0].metadata).not.toHaveProperty('session_file_uuid');
  });

  it('restamps summary and compaction docs with named identity metadata', async () => {
    const identity = await createIdentity(sessionDbId, [sessionDbId]);

    const result = await reconcileSessionDocs(sessionDbId, collection);
    expect(result.ingested).toBe(3);
    expect(result.errors).toBe(0);

    const rows = await client.query<{ metadata: Record<string, unknown> }>(
      `SELECT metadata
         FROM kvec.tracked_files
        WHERE collection_id = $1
          AND (file_path LIKE 'summary:%' OR file_path LIKE 'compaction:%')
        ORDER BY file_path`,
      [collection.id]
    );

    expect(rows.rows).toHaveLength(3);
    for (const row of rows.rows) {
      expect(row.metadata).toMatchObject({
        identity_id: identity.id,
        identity_name: identity.name,
      });
    }
  });

  it('updates identity metadata on unchanged docs after an identity is created', async () => {
    await reconcileSessionDocs(sessionDbId, collection);
    const identity = await createIdentity(sessionDbId, [sessionDbId]);

    const result = await reconcileSessionDocs(sessionDbId, collection);
    expect(result.ingested).toBe(0);
    expect(result.unchanged).toBe(3);

    const meta = await client.query<{ metadata: Record<string, unknown> }>(
      `SELECT c.metadata
         FROM kvec.chunks c
         JOIN kvec.tracked_files f ON f.id = c.file_id
        WHERE f.collection_id = $1
          AND f.file_path LIKE 'summary:%'
        LIMIT 1`,
      [collection.id]
    );
    expect(meta.rows[0].metadata).toMatchObject({
      identity_id: identity.id,
      identity_name: identity.name,
    });
  });

  it('builds identity-expanded kvec filters for named session search', async () => {
    const identity = await createIdentity(sessionDbId, [sessionDbId]);

    const transcriptFilters = await buildSessionSearchFilters(
      { type: 'session', assistant_handle: 'claude-code' },
      { sessionName: identity.name, target: 'transcript' }
    );
    expect(transcriptFilters).toEqual([
      { type: 'session', assistant_handle: 'claude-code', session_id: sessionFileUuid },
    ]);

    const summaryFilters = await buildSessionSearchFilters(
      { type: 'summary', assistant_handle: 'claude-code' },
      { sessionName: identity.name, target: 'summaries' }
    );
    expect(summaryFilters).toEqual([
      { type: 'summary', assistant_handle: 'claude-code', identity_id: identity.id },
      { type: 'summary', assistant_handle: 'claude-code', session_id: sessionFileUuid },
    ]);
  });

  it('falls back to legacy nickname filters when no named identity exists', async () => {
    await client.query(
      `UPDATE sessions SET nickname = 'legacy-sumembed' WHERE id = $1`,
      [sessionDbId]
    );

    const filters = await buildSessionSearchFilters(
      { type: 'session', assistant_handle: 'claude-code' },
      { sessionName: 'legacy-sumembed', target: 'transcript' }
    );

    expect(filters).toEqual([
      { type: 'session', assistant_handle: 'claude-code', session_id: sessionFileUuid },
    ]);
  });

  it('is idempotent — unchanged content is skipped on re-run', async () => {
    await reconcileSessionDocs(sessionDbId, collection);
    const second = await reconcileSessionDocs(sessionDbId, collection);
    expect(second.ingested).toBe(0);
    expect(second.unchanged).toBe(3);
    expect(second.deleted).toBe(0);
  });

  it('removes the kvec doc when a snapshot is trashed and re-adds it on restore', async () => {
    await reconcileSessionDocs(sessionDbId, collection);

    const snap = await client.query<{ id: string }>(
      `SELECT id FROM session_summary_snapshots WHERE session_id = $1 ORDER BY created_at LIMIT 1`,
      [sessionDbId]
    );
    const snapshotId = snap.rows[0].id;

    await client.query(
      `UPDATE session_summary_snapshots SET trashed_at = NOW(), trashed_reason = 'user-deleted' WHERE id = $1`,
      [snapshotId]
    );
    const afterTrash = await reconcileSessionDocs(sessionDbId, collection);
    expect(afterTrash.deleted).toBe(1);
    expect(await trackedDocIds()).not.toContain(`summary:${snapshotId}`);

    await client.query(
      `UPDATE session_summary_snapshots SET trashed_at = NULL, trashed_reason = NULL WHERE id = $1`,
      [snapshotId]
    );
    const afterRestore = await reconcileSessionDocs(sessionDbId, collection);
    expect(afterRestore.ingested).toBe(1);
    expect(await trackedDocIds()).toContain(`summary:${snapshotId}`);
  });

  it('removes the kvec doc when a snapshot is hard-deleted', async () => {
    await reconcileSessionDocs(sessionDbId, collection);

    const snap = await client.query<{ id: string }>(
      `SELECT id FROM session_summary_snapshots WHERE session_id = $1 ORDER BY created_at LIMIT 1`,
      [sessionDbId]
    );
    await client.query(`DELETE FROM session_summary_snapshots WHERE id = $1`, [snap.rows[0].id]);

    const result = await reconcileSessionDocs(sessionDbId, collection);
    expect(result.deleted).toBe(1);
    expect(await trackedDocIds()).not.toContain(`summary:${snap.rows[0].id}`);
  });

  it('removes the kvec doc when a compaction is deleted', async () => {
    await reconcileSessionDocs(sessionDbId, collection);

    const comp = await client.query<{ id: string }>(
      `SELECT id FROM session_compactions WHERE session_id = $1`,
      [sessionDbId]
    );
    await client.query(`DELETE FROM session_compactions WHERE id = $1`, [comp.rows[0].id]);

    const result = await reconcileSessionDocs(sessionDbId, collection);
    expect(result.deleted).toBe(1);
    expect(await trackedDocIds()).not.toContain(`compaction:${comp.rows[0].id}`);
  });

  it('reconcile scoped to one session leaves other sessions untouched', async () => {
    await reconcileSessionDocs(sessionDbId, collection);

    // Second session with one snapshot
    const a = await client.query<{ id: string }>(
      "SELECT id FROM assistants WHERE handle = 'claude-code' LIMIT 1"
    );
    const otherUuid = crypto.randomUUID();
    const other = await client.query<{ id: string }>(
      `INSERT INTO sessions (id, assistant_id, project_dir, file_path, file_size, status)
       VALUES ($1, $2, '-sumembed-test', $3, 100, 'inactive')
       RETURNING id`,
      [otherUuid, a.rows[0].id, `/tmp/sumembed/${otherUuid}.jsonl`]
    );
    await client.query(
      `INSERT INTO session_compactions (session_id, chunk_index, kind, content)
       VALUES ($1, 1, 'claude-compact', 'other session compaction')`,
      [other.rows[0].id]
    );

    // Trash everything on session 1, reconcile only session 2
    await client.query(
      `UPDATE session_summary_snapshots SET trashed_at = NOW(), trashed_reason = 'user-deleted' WHERE session_id = $1`,
      [sessionDbId]
    );
    const result = await reconcileSessionDocs(other.rows[0].id, collection);
    expect(result.ingested).toBe(1);
    expect(result.deleted).toBe(0); // session 1's now-stale docs are out of scope

    // Session 1's summary docs still present until its own reconcile runs
    const docs = await trackedDocIds();
    expect(docs.filter(d => d.startsWith('summary:'))).toHaveLength(2);
  });

  it('deleteSessionKvecDocs removes transcript, summary, and compaction docs by file UUID', async () => {
    await reconcileSessionDocs(sessionDbId, collection);

    // Simulate a previously-embedded transcript doc for the same session
    await collection.ingestContent(
      `session:claude-code/-sumembed-test/${sessionFileUuid}`,
      'User: transcript content here',
      {
        language: 'text',
        metadata: {
          type: 'session',
          session_id: sessionFileUuid,
          project_dir: '-sumembed-test',
          assistant_handle: 'claude-code',
        },
      }
    );
    expect(await trackedDocIds()).toHaveLength(4);

    const deleted = await deleteSessionKvecDocs([sessionFileUuid], collection);
    expect(deleted).toBe(4);
    expect(await trackedDocIds()).toHaveLength(0);
  });

  it('reconcile strips retired metadata keys from unchanged docs', async () => {
    // The rev-7 warning made concrete: content-hash dedup marks an unchanged doc `unchanged`
    // and only refreshes its metadata, and jsonb `old || new` MERGES -- it can add and
    // overwrite but never delete. A retired key would therefore survive in kvec forever.
    // Seed the old shape, reconcile WITHOUT changing content, and prove the key is gone.
    await reconcileSessionDocs(sessionDbId, collection);

    const before = await client.query<{ n: string }>(
      `UPDATE kvec.tracked_files
          SET metadata = metadata || '{"session_db_id":"stale-value"}'::jsonb
        WHERE collection_id = $1
        RETURNING 1`,
      [collection.id]
    );
    expect(Number(before.rowCount)).toBeGreaterThan(0);
    await client.query(
      `UPDATE kvec.chunks SET metadata = metadata || '{"session_db_id":"stale-value"}'::jsonb
        WHERE file_id IN (SELECT id FROM kvec.tracked_files WHERE collection_id = $1)`,
      [collection.id]
    );

    // Content is untouched, so every doc dedups to `unchanged` -- the path that only ever
    // refreshed metadata additively.
    const result = await reconcileSessionDocs(sessionDbId, collection);
    expect(result.unchanged).toBeGreaterThan(0);

    const files = await client.query<{ n: string }>(
      `SELECT count(*) AS n FROM kvec.tracked_files
        WHERE collection_id = $1 AND metadata ? 'session_db_id'`,
      [collection.id]
    );
    expect(files.rows[0].n).toBe('0');

    const chunks = await client.query<{ n: string }>(
      `SELECT count(*) AS n FROM kvec.chunks
        WHERE file_id IN (SELECT id FROM kvec.tracked_files WHERE collection_id = $1)
          AND metadata ? 'session_db_id'`,
      [collection.id]
    );
    expect(chunks.rows[0].n).toBe('0');

    // ...and the canonical key survived the subtraction.
    const canonical = await client.query<{ n: string }>(
      `SELECT count(*) AS n FROM kvec.tracked_files
        WHERE collection_id = $1 AND metadata ? 'session_id'`,
      [collection.id]
    );
    expect(Number(canonical.rows[0].n)).toBeGreaterThan(0);
  });
});
