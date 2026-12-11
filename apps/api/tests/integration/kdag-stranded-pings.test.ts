import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Client } from 'pg';
import { readFile } from 'node:fs/promises';
import { setupTestDb, TEST_DATABASE_URL } from '../setup';

describe('stranded scheduled ping retirement migration', () => {
  let client: Client;
  let worker: Client;
  let workerPid: number;
  let sql: string;
  let definitionId: string;
  let assistantId: string;
  let jobTypeId: number;
  const jobs: string[] = [];

  beforeAll(async () => {
    // Other scheduling suites leave the built-in definition behind. Own a clean
    // fixture, as the migration tests must not depend on suite execution order.
    await setupTestDb();
    client = new Client({ connectionString: TEST_DATABASE_URL });
    worker = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    await worker.connect();
    workerPid = (await worker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const source = await readFile(new URL('../../db/migrate/migrations/20261116213000_retire_stranded_scheduled_pings.sql', import.meta.url), 'utf8');
    sql = source.split(/^--\s*DOWN\s*$/m)[0].split(/^--\s*UP\s*$/m)[1];
    definitionId = (await client.query(`INSERT INTO kdag.job_definitions (key,name) VALUES ('ping-active-sessions','Ping test') RETURNING id`)).rows[0].id;
    assistantId = (await client.query("SELECT id FROM assistants WHERE handle='claude-code'")).rows[0].id;
    jobTypeId = (await client.query("SELECT id FROM kdag.job_types WHERE key='custom'")).rows[0].id;
  });

  afterAll(async () => {
    await client?.query('ROLLBACK');
    if (jobs.length) await client.query('DELETE FROM kdag.jobs WHERE id=ANY($1::uuid[])', [jobs]);
    if (definitionId) await client.query('DELETE FROM kdag.job_definitions WHERE id=$1', [definitionId]);
    await worker?.end();
    await client?.end();
  });

  async function fixture(kind = 'schedule', date = '2026-11-15T00:00:00Z') {
    const jobId = (await client.query(
      'INSERT INTO kdag.jobs (job_type_id,assistant_id,definition_id,launched_by_kind) VALUES ($1,$2,$3,$4) RETURNING id',
      [jobTypeId, assistantId, definitionId, kind],
    )).rows[0].id as string;
    jobs.push(jobId);
    const runId = (await client.query(
      "INSERT INTO kdag.job_runs (job_id,status,created_at) VALUES ($1,'pending',$2) RETURNING id", [jobId,date],
    )).rows[0].id as string;
    return { jobId, runId };
  }

  async function state(runId: string) {
    return (await client.query('SELECT status,started_at,completed_at,error FROM kdag.job_runs WHERE id=$1', [runId])).rows[0];
  }

  it('retires only eligible runs, keeps IDs and remains unchanged when repeated', async () => {
    const { jobId, runId } = await fixture();
    await worker.query(sql);
    const retired = await state(runId);
    expect(retired).toMatchObject({ status: 'failed', started_at: null, error: expect.stringContaining('retired without replay') });
    expect(retired.completed_at).not.toBeNull();
    await worker.query(sql);
    expect(await state(runId)).toEqual(retired);
    expect((await client.query('SELECT id FROM kdag.job_runs WHERE job_id=$1', [jobId])).rows).toEqual([{ id: runId }]);
  });

  it.each(['manual', 'mcp', 'trigger'])('preserves %s runs', async kind => {
    const { runId } = await fixture(kind);
    await worker.query(sql);
    expect((await state(runId)).status).toBe('pending');
  });

  it('preserves runs beyond the verified cutoff', async () => {
    const { runId } = await fixture('schedule', '2026-11-16T21:28:00Z');
    await worker.query(sql);
    expect((await state(runId)).status).toBe('pending');
  });

  it.each(['steps', 'queue', 'started', 'completed', 'output', 'other-definition'])('preserves runs with %s', async reason => {
    const { jobId, runId } = await fixture();
    if (reason === 'steps') await client.query("INSERT INTO kdag.job_steps(job_run_id,step_index,step_type,status) VALUES ($1,0,'code','pending')", [runId]);
    if (reason === 'queue') await client.query('INSERT INTO kdag.job_queue(job_id,run_id) VALUES ($1,$2)', [jobId,runId]);
    if (reason === 'started') await client.query('UPDATE kdag.job_runs SET started_at=NOW() WHERE id=$1', [runId]);
    if (reason === 'completed') await client.query('UPDATE kdag.job_runs SET completed_at=NOW() WHERE id=$1', [runId]);
    if (reason === 'output') await client.query("INSERT INTO kdag.job_outputs(job_run_id,output_format_id,output_text) SELECT $1,id,'existing output' FROM kdag.output_formats WHERE key='text'", [runId]);
    if (reason === 'other-definition') await client.query('UPDATE kdag.jobs SET definition_id=NULL WHERE id=$1', [jobId]);
    await worker.query(sql);
    expect((await state(runId)).status).toBe('pending');
  });

  it.each(['queued', 'running'])('preserves a newer %s execution created while retirement waits for ownership', async status => {
    const { jobId, runId } = await fixture();
    await client.query('BEGIN');
    await client.query('SELECT id FROM kdag.jobs WHERE id=$1 FOR UPDATE', [jobId]);
    const migration = worker.query(sql);
    try {
      await vi.waitFor(async () => {
        expect((await client.query("SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1", [workerPid])).rows[0].wait_event_type).toBe('Lock');
      });
      const newerId = (await client.query('INSERT INTO kdag.job_runs(job_id,status) VALUES ($1,$2) RETURNING id', [jobId,status])).rows[0].id;
      await client.query('COMMIT');
      await migration;
      expect((await state(runId)).status).toBe('pending');
      expect((await state(newerId)).status).toBe(status);
    } finally {
      await client.query('ROLLBACK');
      await migration;
    }
  });
});
