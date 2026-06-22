import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import crypto from 'node:crypto';
import { setupTestDb, TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

// Import the route module + executor AFTER setting DATABASE_URL so the lazy db
// pool connects to the test DB.
import kdagJobsRoutes from '../../src/routes/kdag-jobs';
import { upsertSessionSummary, __resetPhase0CutoffCache } from '../../src/services/kdag-executor';

// Boundary as the executor's strict parser would produce it.
const present = (value: number) => ({ kind: 'present' as const, value });
const missing = () => ({ kind: 'missing' as const });
const invalid = (raw: string) => ({ kind: 'invalid' as const, raw });

// Phase 0 of auto-summarize v2 — the summary content boundary.
//
// prepareJob (job-request.ts) computes a `summary_input_chunk_count` at job
// CREATION (gather) time and persists it as a job_input. The executor reads it
// on completion and writes it to session_summary_snapshots.chunk_count instead
// of re-counting session_chunks when the job finishes. This file validates:
//
//   1. prepareJob persists the correct boundary per mode (full / incremental /
//      consolidate explicit / consolidate all-sources) — asserted via the
//      created job's inputs.
//   2. upsertSessionSummary records the gather-time boundary even when the
//      session grows mid-run (extra chunks land before completion).
//   3. Fail-loud: a post-cutoff job missing the boundary throws on snapshot
//      write; a pre-cutoff job falls back to the completion-time COUNT(*).

const SUMMARIZE_PROMPT = 'summarize: {{transcript}}';
const UPDATE_PROMPT = 'update: {{transcript}}';
const CHUNK_PROMPT = 'chunk: {{transcript}}';
const CONSOLIDATE_PROMPT = 'consolidate: {{transcript}}';

describe('Phase 0 — summary_input_chunk_count boundary', () => {
  let app: FastifyInstance;
  let client: Client;
  let assistantId: string;
  let jobTypeId: number;
  const sessionUuids: string[] = [];
  const createdPromptHandles: string[] = [];

  async function ensurePrompt(handle: string, content: string) {
    const existing = await client.query<{ id: string }>(
      `SELECT id FROM prompts WHERE handle = $1 LIMIT 1`,
      [handle]
    );
    if (existing.rowCount === 0) {
      await client.query(
        `INSERT INTO prompts (handle, title, content) VALUES ($1, $2, $3)`,
        [handle, `${handle} test stub`, content]
      );
      createdPromptHandles.push(handle);
    }
  }

  async function ensureConsolidateDefinitionStub() {
    const existing = await client.query<{ id: string }>(
      `SELECT id FROM kdag.job_definitions WHERE key = 'consolidate-session-summaries' LIMIT 1`
    );
    if (existing.rowCount === 0) {
      await client.query(
        `INSERT INTO kdag.job_definitions (key, name, description, is_system)
         VALUES ('consolidate-session-summaries', 'Consolidate Session Summaries',
                 'Test stub', true)`
      );
      createdPromptHandles.push('__def:consolidate-session-summaries');
    }
  }

  async function newSession(label: string): Promise<{ dbId: string; fileUuid: string }> {
    const fileUuid = crypto.randomUUID();
    sessionUuids.push(fileUuid);
    const res = await client.query<{ id: string }>(
      `INSERT INTO sessions (session_id, assistant_id, file_path, status)
       VALUES ($1, $2, $3, 'active') RETURNING id`,
      [fileUuid, assistantId, `/tmp/test-phase0-${label}-${fileUuid}.jsonl`]
    );
    return { dbId: res.rows[0].id, fileUuid };
  }

  /** Insert N session_chunks starting at chunk_index `from`. */
  async function insertChunks(sessionDbId: string, from: number, count: number) {
    for (let i = 0; i < count; i++) {
      await client.query(
        `INSERT INTO session_chunks (session_id, chunk_index, content)
         VALUES ($1, $2, $3)`,
        [sessionDbId, from + i, `chunk ${from + i} content`]
      );
    }
  }

  /** Land a completed run + live snapshot with the given chunk_count. */
  async function insertLiveSnapshot(
    sessionDbId: string,
    content: string,
    chunkCount: number
  ): Promise<{ snapshotId: string; runId: string }> {
    const job = await client.query<{ id: string }>(
      `INSERT INTO kdag.jobs (job_type_id, assistant_id, requested_by) VALUES ($1, $2, 'test') RETURNING id`,
      [jobTypeId, assistantId]
    );
    const run = await client.query<{ id: string }>(
      `INSERT INTO kdag.job_runs (job_id, status, model) VALUES ($1, 'completed', 'test-model') RETURNING id`,
      [job.rows[0].id]
    );
    const snap = await client.query<{ id: string }>(
      `INSERT INTO session_summary_snapshots (session_id, job_run_id, content, chunk_count)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [sessionDbId, run.rows[0].id, content, chunkCount]
    );
    // Point the session's current summary at it so incremental gathers find it.
    await client.query(
      `INSERT INTO session_summaries (session_id, current_snapshot_id, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (session_id) DO UPDATE SET current_snapshot_id = EXCLUDED.current_snapshot_id`,
      [sessionDbId, snap.rows[0].id]
    );
    return { snapshotId: snap.rows[0].id, runId: run.rows[0].id };
  }

  /** Read a single job_input's content by input type key. */
  async function readInput(jobId: string, key: string): Promise<string | null> {
    const rows = await client.query<{ content: string | null }>(
      `SELECT ji.content
         FROM kdag.job_inputs ji
         JOIN kdag.input_types it ON it.id = ji.input_type_id
        WHERE ji.job_id = $1 AND it.key = $2`,
      [jobId, key]
    );
    return rows.rowCount ? rows.rows[0].content : null;
  }

  /** Create a fresh completed run row (no inputs) for direct upsert tests. */
  async function newRun(): Promise<string> {
    const job = await client.query<{ id: string }>(
      `INSERT INTO kdag.jobs (job_type_id, assistant_id, requested_by) VALUES ($1, $2, 'test') RETURNING id`,
      [jobTypeId, assistantId]
    );
    const run = await client.query<{ id: string }>(
      `INSERT INTO kdag.job_runs (job_id, status, model) VALUES ($1, 'completed', 'test-model') RETURNING id`,
      [job.rows[0].id]
    );
    return run.rows[0].id;
  }

  beforeAll(async () => {
    await setupTestDb();

    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();

    const a = await client.query<{ id: string }>("SELECT id FROM assistants WHERE handle = 'claude-code'");
    assistantId = a.rows[0].id;
    const jt = await client.query<{ id: number }>("SELECT id FROM kdag.job_types WHERE key = 'session_summary'");
    jobTypeId = jt.rows[0].id;

    await ensurePrompt('summarize-session', SUMMARIZE_PROMPT);
    await ensurePrompt('update-session-summary', UPDATE_PROMPT);
    await ensurePrompt('summarize-session-chunk', CHUNK_PROMPT);
    await ensurePrompt('consolidate-session-summaries', CONSOLIDATE_PROMPT);
    await ensureConsolidateDefinitionStub();

    app = Fastify();
    await app.register(kdagJobsRoutes, { prefix: '/api/kdag' });
    await app.ready();
  });

  afterAll(async () => {
    if (sessionUuids.length > 0) {
      await client.query('DELETE FROM sessions WHERE session_id = ANY($1::text[])', [sessionUuids]);
    }
    for (const h of createdPromptHandles) {
      if (h.startsWith('__def:')) {
        await client.query(`DELETE FROM kdag.job_definitions WHERE key = $1`, [h.slice('__def:'.length)]);
      } else {
        await client.query(`DELETE FROM prompts WHERE handle = $1`, [h]);
      }
    }
    await app.close();
    await client.end();
  });

  beforeEach(async () => {
    // Drop orphan jobs tied to this suite's sessions so input lookups are clean.
    if (sessionUuids.length > 0) {
      await client.query(
        `DELETE FROM kdag.jobs WHERE id IN (
           SELECT j.id FROM kdag.jobs j
           JOIN kdag.job_inputs ji ON ji.job_id = j.id
           JOIN sessions s ON s.id = ji.ref_id
           WHERE s.session_id = ANY($1::text[])
         )`,
        [sessionUuids]
      );
    }
  });

  describe('prepareJob persists the boundary at gather time', () => {
    it('full mode: boundary = number of chunks gathered', async () => {
      const { dbId, fileUuid } = await newSession('full');
      await insertChunks(dbId, 0, 4);

      const res = await app.inject({
        method: 'POST',
        url: '/api/kdag/job',
        payload: { job_type: 'session_summary', session_id: fileUuid, mode: 'full' },
      });
      expect(res.statusCode).toBe(201);
      const jobId = JSON.parse(res.payload).job.id;
      expect(await readInput(jobId, 'summary_input_chunk_count')).toBe('4');
    });

    it('incremental mode: boundary = prior chunk_count + new chunks', async () => {
      const { dbId, fileUuid } = await newSession('incremental');
      await insertChunks(dbId, 0, 3);
      // Prior summary covered the first 3 chunks.
      await insertLiveSnapshot(dbId, 'prior summary', 3);
      // Two more chunks arrive.
      await insertChunks(dbId, 3, 2);

      const res = await app.inject({
        method: 'POST',
        url: '/api/kdag/job',
        payload: { job_type: 'session_summary', session_id: fileUuid, mode: 'incremental' },
      });
      expect(res.statusCode).toBe(201);
      const jobId = JSON.parse(res.payload).job.id;
      // chunkOffset (3) + new chunks (2) = 5
      expect(await readInput(jobId, 'summary_input_chunk_count')).toBe('5');
    });

    it('consolidate explicit: boundary = max(selected snapshot.chunk_count)', async () => {
      const { dbId, fileUuid } = await newSession('consol-explicit');
      const a = await insertLiveSnapshot(dbId, 'snap A', 5);
      const b = await insertLiveSnapshot(dbId, 'snap B', 9);

      const res = await app.inject({
        method: 'POST',
        url: '/api/kdag/job',
        payload: {
          job_type: 'session_summary',
          session_id: fileUuid,
          mode: 'consolidate',
          snapshot_ids: [a.snapshotId, b.snapshotId],
        },
      });
      expect(res.statusCode).toBe(201);
      const jobId = JSON.parse(res.payload).job.id;
      expect(await readInput(jobId, 'summary_input_chunk_count')).toBe('9');
    });

    it('consolidate all-sources: boundary = max(snapshot chunk_count, compaction index + 1)', async () => {
      const { dbId, fileUuid } = await newSession('consol-all');
      await insertLiveSnapshot(dbId, 'snap with cc 6', 6);
      await insertLiveSnapshot(dbId, 'snap with cc 4', 4);
      // A compaction at chunk_index 10 → boundary contribution 11, which wins.
      await client.query(
        `INSERT INTO session_chunks (session_id, chunk_index, content)
         VALUES ($1, 10, 'User: This session is being continued — compaction')`,
        [dbId]
      );

      const res = await app.inject({
        method: 'POST',
        url: '/api/kdag/job',
        payload: { job_type: 'session_summary', session_id: fileUuid, mode: 'consolidate' },
      });
      expect(res.statusCode).toBe(201);
      const jobId = JSON.parse(res.payload).job.id;
      expect(await readInput(jobId, 'summary_input_chunk_count')).toBe('11');
    });
  });

  describe('upsertSessionSummary records the gather-time boundary', () => {
    it('uses the passed boundary even when the session grows mid-run', async () => {
      const { dbId } = await newSession('mid-run-growth');
      await insertChunks(dbId, 0, 4); // boundary computed = 4 at gather time
      const runId = await newRun();

      // Simulate chunks landing during the long-running summary job.
      await insertChunks(dbId, 4, 6); // session now has 10 chunks

      const snapId = await upsertSessionSummary(
        dbId,
        runId,
        'the summary',
        present(4), // gather-time boundary
        new Date().toISOString()
      );

      const row = await client.query<{ chunk_count: number }>(
        `SELECT chunk_count FROM session_summary_snapshots WHERE id = $1`,
        [snapId]
      );
      // Records 4 (what it covered), NOT 10 (completion-time count).
      expect(row.rows[0].chunk_count).toBe(4);
    });

    it('a follow-up incremental reads from exactly the prior boundary forward', async () => {
      const { dbId, fileUuid } = await newSession('incr-no-skip');
      await insertChunks(dbId, 0, 4);
      const runId = await newRun();
      await insertChunks(dbId, 4, 6); // grows mid-run to 10
      const snapId = await upsertSessionSummary(dbId, runId, 'first', present(4), new Date().toISOString());
      await client.query(
        `INSERT INTO session_summaries (session_id, current_snapshot_id, updated_at)
         VALUES ($1, $2, NOW())
         ON CONFLICT (session_id) DO UPDATE SET current_snapshot_id = EXCLUDED.current_snapshot_id`,
        [dbId, snapId]
      );

      // Next incremental should pick up at chunk 4 → 6 new chunks → boundary 10,
      // none of chunks 4..9 skipped.
      const res = await app.inject({
        method: 'POST',
        url: '/api/kdag/job',
        payload: { job_type: 'session_summary', session_id: fileUuid, mode: 'incremental' },
      });
      expect(res.statusCode).toBe(201);
      const jobId = JSON.parse(res.payload).job.id;
      expect(await readInput(jobId, 'summary_input_chunk_count')).toBe('10');
      // Transcript should contain chunk 4 (the first not-yet-covered chunk).
      const transcript = await readInput(jobId, 'transcript');
      expect(transcript).toContain('chunk 4 content');
      expect(transcript).not.toContain('chunk 3 content');
    });
  });

  describe('fail-loud / fallback discriminator (DB-local cutoff)', () => {
    // The cutoff is schema_migrations.applied_at for the Phase-0 boundary
    // migration on THIS db — not a wall-clock constant — so a job created on a
    // pre-Phase-0 machine and rerun after the pull falls back instead of falsely
    // failing. Derive the cutoff and pick created_at values on either side.
    let appliedAtMs: number;

    beforeAll(async () => {
      const row = await client.query<{ applied_at: string }>(
        `SELECT applied_at FROM schema_migrations WHERE version = '20260618160000'`
      );
      expect(row.rowCount).toBe(1);
      appliedAtMs = Date.parse(row.rows[0].applied_at);
      __resetPhase0CutoffCache();
    });

    const afterCutoff = () => new Date(appliedAtMs + 60_000).toISOString();
    const beforeCutoff = () => new Date(appliedAtMs - 60_000).toISOString();

    it('throws when a post-cutoff job has no boundary', async () => {
      const { dbId } = await newSession('post-cutoff-missing');
      await insertChunks(dbId, 0, 2);
      const runId = await newRun();

      await expect(
        upsertSessionSummary(dbId, runId, 'x', missing(), afterCutoff())
      ).rejects.toThrow(/missing its summary_input_chunk_count/);
    });

    it('throws when a post-cutoff job has a malformed boundary (P2)', async () => {
      const { dbId } = await newSession('post-cutoff-malformed');
      await insertChunks(dbId, 0, 2);
      const runId = await newRun();

      await expect(
        upsertSessionSummary(dbId, runId, 'x', invalid('12abc'), afterCutoff())
      ).rejects.toThrow(/malformed summary_input_chunk_count/);
    });

    it('rejects a negative boundary string at parse time (P2)', async () => {
      // The strict parser treats '-1' as invalid, so a post-cutoff job fails
      // loud rather than writing chunk_count = -1.
      const { dbId } = await newSession('post-cutoff-negative');
      await insertChunks(dbId, 0, 2);
      const runId = await newRun();

      await expect(
        upsertSessionSummary(dbId, runId, 'x', invalid('-1'), afterCutoff())
      ).rejects.toThrow(/malformed summary_input_chunk_count/);
    });

    it('falls back to completion-time count for a pre-cutoff job', async () => {
      const { dbId } = await newSession('pre-cutoff-fallback');
      await insertChunks(dbId, 0, 7);
      const runId = await newRun();

      const snapId = await upsertSessionSummary(dbId, runId, 'legacy', missing(), beforeCutoff());
      const row = await client.query<{ chunk_count: number }>(
        `SELECT chunk_count FROM session_summary_snapshots WHERE id = $1`,
        [snapId]
      );
      expect(row.rows[0].chunk_count).toBe(7);
    });
  });
});
