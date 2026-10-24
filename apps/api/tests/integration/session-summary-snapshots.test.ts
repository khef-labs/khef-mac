import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import sessionSearchRoutes from '../../src/routes/session-search';
import kdagJobsRoutes from '../../src/routes/kdag-jobs';
import { summarySnapshotBelongsToSession } from '../../src/services/compact-summary';

const SESSION_UUID = 'c0333333-4444-5555-6666-777788889999';

describe('Session summary snapshots endpoint', () => {
  let app: FastifyInstance;
  let client: Client;
  let assistantId: string;
  let sessionDbId: string;
  let currentSnapshotId: string;
  let historicalSnapshotId: string;
  let jobId: string;
  const jobIds: string[] = [];
  const definitionIds: string[] = [];

  beforeAll(async () => {
    app = Fastify();
    app.register(sessionSearchRoutes, { prefix: '/api/sessions' });
    app.register(kdagJobsRoutes, { prefix: '/api/kdag' });
    await app.ready();
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    const a = await client.query<{ id: string }>("SELECT id FROM assistants WHERE handle = 'claude-code'");
    assistantId = a.rows[0].id;
  });

  afterAll(async () => {
    await client.query('DELETE FROM sessions WHERE id = $1', [SESSION_UUID]);
    await client.query('DELETE FROM kdag.jobs WHERE id = ANY($1::uuid[])', [jobIds]);
    await client.query('DELETE FROM kdag.job_definitions WHERE id = ANY($1::uuid[])', [definitionIds]);
    await client.end();
    await app.close();
  });

  beforeEach(async () => {
    await client.query('DELETE FROM sessions WHERE id = $1', [SESSION_UUID]);
    const s = await client.query<{ id: string }>(
      `INSERT INTO sessions (id, assistant_id, file_path) VALUES ($1, $2, $3) RETURNING id`,
      [SESSION_UUID, assistantId, '/tmp/test-summary-snapshots.jsonl']
    );
    sessionDbId = s.rows[0].id;

    const jobType = await client.query<{ id: number }>("SELECT id FROM kdag.job_types WHERE key = 'session_summary'");
    const job = await client.query<{ id: string }>(
      `INSERT INTO kdag.jobs (job_type_id, assistant_id, requested_by)
       VALUES ($1, $2, 'test') RETURNING id`,
      [jobType.rows[0].id, assistantId]
    );
    jobId = job.rows[0].id;
    jobIds.push(jobId);
    const run = await client.query<{ id: string }>(
      `INSERT INTO kdag.job_runs (job_id, status, model)
       VALUES ($1, 'completed', 'claude-sonnet-4-6') RETURNING id`,
      [job.rows[0].id]
    );
    const historical = await client.query<{ id: string }>(
      `INSERT INTO session_summary_snapshots (session_id, job_run_id, content, chunk_count)
       VALUES ($1, $2, 'historical summary', 1) RETURNING id`,
      [sessionDbId, run.rows[0].id]
    );
    const current = await client.query<{ id: string }>(
      `INSERT INTO session_summary_snapshots (session_id, job_run_id, content, chunk_count)
       VALUES ($1, $2, 'current summary', 1) RETURNING id`,
      [sessionDbId, run.rows[0].id]
    );
    historicalSnapshotId = historical.rows[0].id;
    currentSnapshotId = current.rows[0].id;

    await client.query(
      `INSERT INTO session_summaries (session_id, current_snapshot_id)
       VALUES ($1, $2)`,
      [sessionDbId, currentSnapshotId]
    );
  });

    it('loads the exact requested snapshot instead of the newer current summary', async () => {
      const response = await app.inject({ method: 'GET', url: `/api/sessions/${historicalSnapshotId}/summary` });
      expect(response.statusCode).toBe(200);
      expect(response.json().summary.id).toBe(historicalSnapshotId);
      expect(response.json().summary.content).toBe('historical summary');
    });

    it('updates a historical summary snapshot for the session', async () => {
    const response = await app.inject({
      method: 'PATCH',
      url: `/api/sessions/${sessionDbId}/summary/snapshots/${historicalSnapshotId}`,
      payload: { content: 'edited historical summary' },
    });
    expect(response.statusCode).toBe(200);

    const body = JSON.parse(response.payload);
    expect(body.snapshot.id).toBe(historicalSnapshotId);
    expect(body.snapshot.content).toBe('edited historical summary');
    expect(body.snapshot.updated_at).toBeNull();

    const stored = await client.query<{ content: string }>(
      'SELECT content FROM session_summary_snapshots WHERE id = $1',
      [historicalSnapshotId]
    );
    expect(stored.rows[0].content).toBe('edited historical summary');
  });

  it('exposes the exact saved summary for job list and job detail actions', async () => {
    const result = await client.query<{ job_id: string }>(
      `SELECT jr.job_id FROM session_summary_snapshots sss
       JOIN kdag.job_runs jr ON jr.id = sss.job_run_id WHERE sss.id = $1`, [currentSnapshotId],
    );
    const jobId = result.rows[0].job_id;
    const detail = await app.inject({ method: 'GET', url: `/api/kdag/job/${jobId}` });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().runs[0]).toMatchObject({
      summary_snapshot_id: currentSnapshotId, summary_session_id: SESSION_UUID,
    });
    const list = await app.inject({ method: 'GET', url: '/api/kdag/jobs?job_type=session_summary&limit=100' });
    expect(list.statusCode).toBe(200);
    expect(list.json().jobs.find((job: { id: string }) => job.id === jobId)?.latest_run).toMatchObject({
      summary_snapshot_id: currentSnapshotId, summary_session_id: SESSION_UUID,
    });
    await client.query("UPDATE session_summary_snapshots SET trashed_at = NOW(), trashed_reason = 'user-deleted' WHERE session_id = $1", [SESSION_UUID]);
    const trashed = await app.inject({ method: 'GET', url: `/api/kdag/job/${jobId}` });
    expect(trashed.json().runs[0].summary_snapshot_id).toBeNull();
  });

  it('keeps current and historical summaries available after deleting their generating job', async () => {
    const removed = await app.inject({ method: 'DELETE', url: `/api/kdag/jobs/${jobId}` });
    expect(removed.statusCode).toBe(204);
    const rows = await client.query('SELECT id, job_run_id, assistant_handle FROM session_summary_snapshots WHERE session_id = $1', [sessionDbId]);
    expect(rows.rows).toHaveLength(2);
    expect(rows.rows.every(r => r.job_run_id === null && r.assistant_handle === 'claude-code')).toBe(true);
    const current = await app.inject({ method: 'GET', url: `/api/sessions/${SESSION_UUID}/summary` });
    expect(current.statusCode).toBe(200);
    expect(current.json().summary.content).toBe('current summary');
    expect(current.json().snapshots).toHaveLength(2);
    const exact = await app.inject({ method: 'GET', url: `/api/sessions/${historicalSnapshotId}/summary` });
    expect(exact.statusCode).toBe(200);
    expect(exact.json().summary.content).toBe('historical summary');
    const detail = await app.inject({ method: 'GET', url: `/api/sessions/${SESSION_UUID}/summary/snapshots/${historicalSnapshotId}` });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().snapshot.assistant_handle).toBe('claude-code');
    const exported = await app.inject({ method: 'GET', url: `/api/sessions/${SESSION_UUID}/summary/export?scope=all` });
    expect(exported.statusCode).toBe(200);
    expect(exported.json().text).toContain('historical summary');
    expect(exported.json().text).toContain('current summary');
    expect(await summarySnapshotBelongsToSession(SESSION_UUID, historicalSnapshotId)).toBe(true);
    expect(await summarySnapshotBelongsToSession('other-session', historicalSnapshotId)).toBe(false);
  });

  it('supports summary snapshots with no generating job at all', async () => {
    const saved = await client.query<{ id: string }>(`INSERT INTO session_summary_snapshots (session_id, content, assistant_handle) VALUES ($1, 'independent summary', 'codex-cli') RETURNING id`, [sessionDbId]);
    const id = saved.rows[0].id;
    const response = await app.inject({ method: 'GET', url: `/api/sessions/${id}/summary` });
    expect(response.statusCode).toBe(200);
    expect(response.json().summary.content).toBe('independent summary');
    expect(response.json().summary.assistant_handle).toBe('codex-cli');
    expect(await summarySnapshotBelongsToSession(SESSION_UUID, id)).toBe(true);
  });

  it('preserves consolidation provenance after its job is removed', async () => {
    let definition = await client.query<{ id: string }>("SELECT id FROM kdag.job_definitions WHERE key = 'consolidate-session-summaries'");
    if (!definition.rows.length) {
      definition = await client.query<{ id: string }>("INSERT INTO kdag.job_definitions (key, name) VALUES ('consolidate-session-summaries', 'Independent summary provenance test') RETURNING id");
      definitionIds.push(definition.rows[0].id);
    }
    const job = await client.query<{ id: string }>("INSERT INTO kdag.jobs (job_type_id, definition_id, assistant_id, requested_by) VALUES ((SELECT id FROM kdag.job_types WHERE key = 'session_summary'), $1, $2, 'test') RETURNING id", [definition.rows[0].id, assistantId]);
    jobIds.push(job.rows[0].id);
    const run = await client.query<{ id: string }>("INSERT INTO kdag.job_runs (job_id, status) VALUES ($1, 'completed') RETURNING id", [job.rows[0].id]);
    const saved = await client.query<{ id: string }>("INSERT INTO session_summary_snapshots (session_id, job_run_id, content) VALUES ($1, $2, 'consolidated summary') RETURNING id", [sessionDbId, run.rows[0].id]);
    await client.query('DELETE FROM kdag.jobs WHERE id = $1', [job.rows[0].id]);
    const response = await app.inject({ method: 'GET', url: `/api/sessions/${SESSION_UUID}/summary` });
    expect(response.statusCode).toBe(200);
    expect(response.json().snapshots.find((s: { id: string }) => s.id === saved.rows[0].id)).toMatchObject({ consolidated: true, assistant_handle: 'claude-code' });
  });

  it('updates session summary metadata when editing the current snapshot', async () => {
    const response = await app.inject({
      method: 'PATCH',
      url: `/api/sessions/${SESSION_UUID}/summary/snapshots/${currentSnapshotId}`,
      payload: { content: 'edited current summary' },
    });
    expect(response.statusCode).toBe(200);

    const body = JSON.parse(response.payload);
    expect(body.snapshot.id).toBe(currentSnapshotId);
    expect(body.snapshot.content).toBe('edited current summary');
    expect(body.snapshot.updated_at).toEqual(expect.any(String));

    const stored = await client.query<{ content: string }>(
      'SELECT content FROM session_summary_snapshots WHERE id = $1',
      [currentSnapshotId]
    );
    expect(stored.rows[0].content).toBe('edited current summary');
  });

  it('returns 404 when updating a snapshot from another session', async () => {
    const other = await client.query<{ id: string }>(
      `INSERT INTO sessions (id, assistant_id, file_path) VALUES ($1, $2, $3) RETURNING id`,
      ['c0666666-0000-0000-0000-000000000000', assistantId, '/tmp/test-other-summary-snapshot.jsonl']
    );
    try {
      const response = await app.inject({
        method: 'PATCH',
        url: `/api/sessions/${other.rows[0].id}/summary/snapshots/${historicalSnapshotId}`,
        payload: { content: 'wrong session edit' },
      });
      expect(response.statusCode).toBe(404);
    } finally {
      await client.query('DELETE FROM sessions WHERE id = $1', [other.rows[0].id]);
    }
  });
});
