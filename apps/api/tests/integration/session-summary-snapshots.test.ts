import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import sessionSearchRoutes from '../../src/routes/session-search';

const SESSION_UUID = 'c0333333-4444-5555-6666-777788889999';

describe('Session summary snapshots endpoint', () => {
  let app: FastifyInstance;
  let client: Client;
  let assistantId: string;
  let sessionDbId: string;
  let currentSnapshotId: string;
  let historicalSnapshotId: string;

  beforeAll(async () => {
    app = Fastify();
    app.register(sessionSearchRoutes, { prefix: '/api/sessions' });
    await app.ready();
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    const a = await client.query<{ id: string }>("SELECT id FROM assistants WHERE handle = 'claude-code'");
    assistantId = a.rows[0].id;
  });

  afterAll(async () => {
    await client.query('DELETE FROM sessions WHERE session_id = $1', [SESSION_UUID]);
    await client.end();
    await app.close();
  });

  beforeEach(async () => {
    await client.query('DELETE FROM sessions WHERE session_id = $1', [SESSION_UUID]);
    const s = await client.query<{ id: string }>(
      `INSERT INTO sessions (session_id, assistant_id, file_path) VALUES ($1, $2, $3) RETURNING id`,
      [SESSION_UUID, assistantId, '/tmp/test-summary-snapshots.jsonl']
    );
    sessionDbId = s.rows[0].id;

    const jobType = await client.query<{ id: number }>("SELECT id FROM kdag.job_types WHERE key = 'session_summary'");
    const job = await client.query<{ id: string }>(
      `INSERT INTO kdag.jobs (job_type_id, assistant_id, requested_by)
       VALUES ($1, $2, 'test') RETURNING id`,
      [jobType.rows[0].id, assistantId]
    );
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
      `INSERT INTO sessions (session_id, assistant_id, file_path) VALUES ($1, $2, $3) RETURNING id`,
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
