import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import crypto from 'node:crypto';
import { setupTestDb, TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

// Import the route module AFTER setting DATABASE_URL so the lazy db pool
// connects to the test DB.
import kdagJobsRoutes from '../../src/routes/kdag-jobs';

// Validates the selective-consolidate API contract:
//   - POST /api/kdag/job  with mode=consolidate and snapshot_ids (≥2 live)
//     succeeds, gathers only those snapshots, omits compactions, and persists
//     the explicit set on a consolidate_source_ids job_input row.
//   - Various invalid snapshot_ids inputs return HTTP 400.
//   - Omitting snapshot_ids preserves the previous all-or-nothing behavior.
//
// The test never executes the job — it asserts the prepareJob /
// createKdagJobFromRequest contract by inspecting the rows the create
// path lands. POST /job (not /job/:id/run) is the right surface.

const PROMPT_STUB = 'merge these summaries: {{transcript}}';

describe('POST /api/kdag/job — consolidate with snapshot_ids', () => {
  let app: FastifyInstance;
  let client: Client;
  let assistantId: string;
  let jobTypeId: number;
  const sessionUuids: string[] = [];
  let weCreatedPromptStub = false;
  let weCreatedDefinitionStub = false;

  async function ensurePromptStub() {
    const existing = await client.query<{ id: string }>(
      `SELECT id FROM prompts WHERE handle = 'consolidate-session-summaries' LIMIT 1`
    );
    if (existing.rowCount === 0) {
      await client.query(
        `INSERT INTO prompts (handle, title, content)
         VALUES ('consolidate-session-summaries', 'Consolidate test stub', $1)`,
        [PROMPT_STUB]
      );
      weCreatedPromptStub = true;
    }
  }

  async function ensureDefinitionStub() {
    const existing = await client.query<{ id: string }>(
      `SELECT id FROM kdag.job_definitions WHERE key = 'consolidate-session-summaries' LIMIT 1`
    );
    if (existing.rowCount === 0) {
      await client.query(
        `INSERT INTO kdag.job_definitions (key, name, description, is_system)
         VALUES ('consolidate-session-summaries', 'Consolidate Session Summaries',
                 'Test stub: real definition seed not present in migration-only test DB', true)`
      );
      weCreatedDefinitionStub = true;
    }
  }

  async function newSession(label: string): Promise<{ dbId: string; fileUuid: string }> {
    const fileUuid = crypto.randomUUID();
    sessionUuids.push(fileUuid);
    const res = await client.query<{ id: string }>(
      `INSERT INTO sessions (id, assistant_id, file_path, status)
       VALUES ($1, $2, $3, 'active') RETURNING id`,
      [fileUuid, assistantId, `/tmp/test-consolidate-snap-ids-${label}-${fileUuid}.jsonl`]
    );
    return { dbId: res.rows[0].id, fileUuid };
  }

  /** Land a live snapshot for `sessionDbId` with the given content. */
  async function insertLiveSnapshot(sessionDbId: string, content: string): Promise<string> {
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
       VALUES ($1, $2, $3, 1) RETURNING id`,
      [sessionDbId, run.rows[0].id, content]
    );
    return snap.rows[0].id;
  }

  /** Land a soft-deleted (trashed) snapshot — used for the "trashed id" 400 case. */
  async function insertTrashedSnapshot(sessionDbId: string): Promise<string> {
    const id = await insertLiveSnapshot(sessionDbId, 'already deleted');
    await client.query(
      `UPDATE session_summary_snapshots
          SET trashed_at = NOW(), trashed_reason = 'user-deleted'
        WHERE id = $1`,
      [id]
    );
    return id;
  }

  /** Read the gathered transcript + sidecar input for a created job. */
  async function readJobInputs(jobId: string): Promise<{
    transcript: string | null;
    sourceIds: string | null;
  }> {
    const rows = await client.query<{ key: string; content: string | null }>(
      `SELECT it.key, ji.content
         FROM kdag.job_inputs ji
         JOIN kdag.input_types it ON it.id = ji.input_type_id
        WHERE ji.job_id = $1`,
      [jobId]
    );
    let transcript: string | null = null;
    let sourceIds: string | null = null;
    for (const r of rows.rows) {
      if (r.key === 'transcript') transcript = r.content;
      if (r.key === 'consolidate_source_ids') sourceIds = r.content;
    }
    return { transcript, sourceIds };
  }

  beforeAll(async () => {
    await setupTestDb();

    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();

    const a = await client.query<{ id: string }>("SELECT id FROM assistants WHERE handle = 'claude-code'");
    assistantId = a.rows[0].id;
    const jt = await client.query<{ id: number }>("SELECT id FROM kdag.job_types WHERE key = 'session_summary'");
    jobTypeId = jt.rows[0].id;

    await ensurePromptStub();
    await ensureDefinitionStub();

    app = Fastify();
    await app.register(kdagJobsRoutes, { prefix: '/api/kdag' });
    await app.ready();
  });

  afterAll(async () => {
    if (sessionUuids.length > 0) {
      await client.query('DELETE FROM sessions WHERE id = ANY($1::text[])', [sessionUuids]);
    }
    if (weCreatedPromptStub) {
      await client.query(`DELETE FROM prompts WHERE handle = 'consolidate-session-summaries'`);
    }
    if (weCreatedDefinitionStub) {
      await client.query(`DELETE FROM kdag.job_definitions WHERE key = 'consolidate-session-summaries'`);
    }
    await app.close();
    await client.end();
  });

  beforeEach(async () => {
    // Drop any orphan jobs from prior test runs in this suite so input lookups
    // are predictable. Cascades to job_runs / job_inputs.
    if (sessionUuids.length > 0) {
      await client.query(
        `DELETE FROM kdag.jobs WHERE id IN (
           SELECT j.id FROM kdag.jobs j
           JOIN kdag.job_inputs ji ON ji.job_id = j.id
           JOIN sessions s ON s.id = ji.ref_id
           WHERE s.id = ANY($1::text[])
         )`,
        [sessionUuids]
      );
    }
  });

  describe('happy path', () => {
    it('succeeds with valid 2-id explicit selection and persists the source set', async () => {
      const { dbId, fileUuid } = await newSession('happy');
      const idA = await insertLiveSnapshot(dbId, 'snapshot A body');
      const idB = await insertLiveSnapshot(dbId, 'snapshot B body');
      // A third snapshot exists but is NOT picked — the gather must skip it.
      const idC = await insertLiveSnapshot(dbId, 'snapshot C body — should not appear');

      const res = await app.inject({
        method: 'POST',
        url: '/api/kdag/job',
        payload: {
          job_type: 'session_summary',
          session_id: fileUuid,
          mode: 'consolidate',
          snapshot_ids: [idA, idB],
        },
      });
      expect(res.statusCode).toBe(201);
      const body = JSON.parse(res.payload);
      const jobId = body.job.id;
      expect(jobId).toBeTruthy();

      const inputs = await readJobInputs(jobId);

      // The transcript must include both picked snapshot bodies and NOT the
      // unpicked one.
      expect(inputs.transcript).toContain('snapshot A body');
      expect(inputs.transcript).toContain('snapshot B body');
      expect(inputs.transcript).not.toContain('should not appear');

      // The explicit set landed as a sidecar input — newline-joined, in
      // sss.created_at ASC order (idA first because it was inserted first).
      expect(inputs.sourceIds).not.toBeNull();
      const persisted = inputs.sourceIds!.split('\n').filter(s => s.length > 0);
      expect(persisted).toHaveLength(2);
      expect(persisted).toContain(idA);
      expect(persisted).toContain(idB);
      expect(persisted).not.toContain(idC);
    });

    it('omits compactions even when present, because selection is explicit narrowing', async () => {
      const { dbId, fileUuid } = await newSession('no-compactions');
      const idA = await insertLiveSnapshot(dbId, 'pick-A');
      const idB = await insertLiveSnapshot(dbId, 'pick-B');
      // Plant a compaction; without snapshot_ids it would land in the gather.
      await client.query(
        `INSERT INTO session_compactions (session_id, chunk_index, kind, content)
         VALUES ($1, 0, 'automatic', 'compaction body marker')`,
        [dbId]
      );

      const res = await app.inject({
        method: 'POST',
        url: '/api/kdag/job',
        payload: {
          job_type: 'session_summary',
          session_id: fileUuid,
          mode: 'consolidate',
          snapshot_ids: [idA, idB],
        },
      });
      expect(res.statusCode).toBe(201);
      const body = JSON.parse(res.payload);
      const inputs = await readJobInputs(body.job.id);
      expect(inputs.transcript).toContain('pick-A');
      expect(inputs.transcript).toContain('pick-B');
      expect(inputs.transcript).not.toContain('compaction body marker');
    });
  });

  it('can consolidate archived snapshots after their generation jobs are cleaned up', async () => {
    const { dbId, fileUuid } = await newSession('independent');
    const idA = await insertLiveSnapshot(dbId, 'independent snapshot A');
    const idB = await insertLiveSnapshot(dbId, 'independent snapshot B');
    await client.query(`DELETE FROM kdag.jobs WHERE id IN (
      SELECT jr.job_id FROM kdag.job_runs jr
      JOIN session_summary_snapshots sss ON sss.job_run_id = jr.id
      WHERE sss.id = ANY($1::uuid[]))`, [[idA, idB]]);
    const response = await app.inject({ method: 'POST', url: '/api/kdag/job', payload: {
      job_type: 'session_summary', session_id: fileUuid, mode: 'consolidate', snapshot_ids: [idA, idB],
    } });
    expect(response.statusCode).toBe(201);
    const inputs = await readJobInputs(response.json().job.id);
    expect(inputs.transcript).toContain('independent snapshot A');
    expect(inputs.transcript).toContain('independent snapshot B');
    expect(inputs.transcript).toContain('claude-code');
  });

  describe('backwards-compat — no snapshot_ids', () => {
    it('falls back to all-or-nothing gather (every live snapshot + every compaction)', async () => {
      const { dbId, fileUuid } = await newSession('backcompat');
      await insertLiveSnapshot(dbId, 'live-1');
      await insertLiveSnapshot(dbId, 'live-2');
      await client.query(
        `INSERT INTO session_compactions (session_id, chunk_index, kind, content)
         VALUES ($1, 0, 'automatic', 'compaction in fallback')`,
        [dbId]
      );

      const res = await app.inject({
        method: 'POST',
        url: '/api/kdag/job',
        payload: {
          job_type: 'session_summary',
          session_id: fileUuid,
          mode: 'consolidate',
        },
      });
      expect(res.statusCode).toBe(201);
      const body = JSON.parse(res.payload);
      const inputs = await readJobInputs(body.job.id);
      expect(inputs.transcript).toContain('live-1');
      expect(inputs.transcript).toContain('live-2');
      expect(inputs.transcript).toContain('compaction in fallback');
      // No sidecar input on the all-or-nothing path.
      expect(inputs.sourceIds).toBeNull();
    });
  });

  describe('validation failures (400)', () => {
    it('rejects snapshot_ids with only 1 id', async () => {
      const { dbId, fileUuid } = await newSession('one-id');
      const idA = await insertLiveSnapshot(dbId, 'lonely');

      const res = await app.inject({
        method: 'POST',
        url: '/api/kdag/job',
        payload: {
          job_type: 'session_summary',
          session_id: fileUuid,
          mode: 'consolidate',
          snapshot_ids: [idA],
        },
      });
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.payload).error).toMatch(/at least 2/);
    });

    it('rejects snapshot_ids containing a trashed snapshot', async () => {
      const { dbId, fileUuid } = await newSession('trashed');
      const idLive = await insertLiveSnapshot(dbId, 'live');
      const idTrashed = await insertTrashedSnapshot(dbId);

      const res = await app.inject({
        method: 'POST',
        url: '/api/kdag/job',
        payload: {
          job_type: 'session_summary',
          session_id: fileUuid,
          mode: 'consolidate',
          snapshot_ids: [idLive, idTrashed],
        },
      });
      expect(res.statusCode).toBe(400);
      const errBody = JSON.parse(res.payload);
      expect(errBody.error).toMatch(/invalid for this session/);
      expect(errBody.error).toContain(idTrashed);
    });

    it('rejects snapshot_ids containing a foreign-session id', async () => {
      const { dbId: dbIdA, fileUuid: uuidA } = await newSession('a');
      const { dbId: dbIdB } = await newSession('b');
      const idOwn = await insertLiveSnapshot(dbIdA, 'belongs to A');
      const idForeign = await insertLiveSnapshot(dbIdB, 'belongs to B');

      const res = await app.inject({
        method: 'POST',
        url: '/api/kdag/job',
        payload: {
          job_type: 'session_summary',
          session_id: uuidA,
          mode: 'consolidate',
          snapshot_ids: [idOwn, idForeign],
        },
      });
      expect(res.statusCode).toBe(400);
      const errBody = JSON.parse(res.payload);
      expect(errBody.error).toMatch(/invalid for this session/);
      expect(errBody.error).toContain(idForeign);
    });

    it('rejects snapshot_ids containing an unknown uuid', async () => {
      const { dbId, fileUuid } = await newSession('unknown');
      const idA = await insertLiveSnapshot(dbId, 'real');
      const ghostId = '00000000-0000-7000-8000-000000000000';

      const res = await app.inject({
        method: 'POST',
        url: '/api/kdag/job',
        payload: {
          job_type: 'session_summary',
          session_id: fileUuid,
          mode: 'consolidate',
          snapshot_ids: [idA, ghostId],
        },
      });
      expect(res.statusCode).toBe(400);
      const errBody = JSON.parse(res.payload);
      expect(errBody.error).toMatch(/invalid for this session/);
      expect(errBody.error).toContain(ghostId);
    });
  });
});
