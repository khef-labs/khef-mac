import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Client } from 'pg';
import { fileURLToPath } from 'node:url';
import { TEST_DATABASE_URL } from '../setup';

vi.mock('../../src/services/kdag-completion-notify', () => ({ notifyKdagJobCompletion: vi.fn() }));

process.env.DATABASE_URL = TEST_DATABASE_URL;
import { executeJob, rerunJobFromStep } from '../../src/services/kdag-executor';
import { createAndRunKdagJobFromRequest, createKdagJobFromRequest } from '../../src/services/task-runner/job-request';

describe('Kdag real run-start transitions', () => {
  let client: Client;
  let definitionId: string;
  const definitionKey = 'test-run-start';
  const jobs: string[] = [];

  beforeAll(async () => {
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    definitionId = (await client.query(
      'INSERT INTO kdag.job_definitions (key, name) VALUES ($1, $2) RETURNING id',
      [definitionKey, 'Run-start regression'],
    )).rows[0].id;
    await client.query(
      `INSERT INTO kdag.job_definition_steps
        (definition_id, step_index, key, name, step_type, input_source, input_config, config)
       VALUES ($1, 0, 'echo', 'Echo test input', 'code', 'template', $2, $3)`,
      [definitionId, JSON.stringify({ template: 'run-start-regression' }), JSON.stringify({
        script_path: fileURLToPath(new URL('../fixtures/kdag-code-step-metadata.js', import.meta.url)),
      })],
    );
  });

  afterAll(async () => {
    if (jobs.length) await client.query('DELETE FROM kdag.jobs WHERE id = ANY($1::uuid[])', [jobs]);
    if (definitionId) await client.query('DELETE FROM kdag.job_definitions WHERE id = $1', [definitionId]);
    await client?.end();
  });

  async function newJob() {
    const job = await createKdagJobFromRequest({ definition_key: definitionKey });
    jobs.push(job.jobId);
    return job.jobId;
  }

  async function newRun(jobId: string, status: string) {
    return (await client.query(
      'INSERT INTO kdag.job_runs (job_id, status) VALUES ($1, $2) RETURNING id', [jobId, status],
    )).rows[0].id as string;
  }

  async function expectCompleted(runId: string, jobId: string) {
    const run = (await client.query('SELECT status, started_at, completed_at FROM kdag.job_runs WHERE id=$1', [runId])).rows[0];
    expect(run.status).toBe('completed');
    expect(run.started_at).not.toBeNull();
    expect(run.completed_at).not.toBeNull();
    const steps = await client.query('SELECT status, output_text FROM kdag.job_steps WHERE job_run_id=$1', [runId]);
    expect(steps.rows).toHaveLength(1);
    expect(steps.rows[0].status).toBe('completed');
    expect(JSON.parse(steps.rows[0].output_text)).toEqual({ job_id: jobId, input: 'run-start-regression' });
  }

  it('executes an immediate scheduled submission through the real request and executor code', async () => {
    const result = await createAndRunKdagJobFromRequest(
      { definition_key: definitionKey }, { queue: false }, { kind: 'schedule', id: null },
    );
    jobs.push(result.jobId);
    expect(result.status).toBe('started');
    await vi.waitFor(async () => {
      await expectCompleted(result.runId, result.jobId);
    }, { timeout: 5000 });
  });

  it.each(['pending', 'queued'])('starts an existing %s run without creating another run', async status => {
    const jobId = await newJob();
    const runId = await newRun(jobId, status);
    expect(await executeJob(jobId, { existingRunId: runId })).toBe(runId);
    await expectCompleted(runId, jobId);
    expect((await client.query('SELECT id FROM kdag.job_runs WHERE job_id=$1', [jobId])).rows).toEqual([{ id: runId }]);
  });

  it.each(['pending', 'queued'])('reruns from a step with an existing %s run', async status => {
    const jobId = await newJob();
    await executeJob(jobId);
    const runId = await newRun(jobId, status);
    expect(await rerunJobFromStep(jobId, 'echo', { existingRunId: runId })).toBe(runId);
    await expectCompleted(runId, jobId);
  });

  it.each(['pending', 'queued'])('does not execute a canceled %s run', async status => {
    const jobId = await newJob();
    await executeJob(jobId);
    const runId = await newRun(jobId, status);
    await client.query('INSERT INTO kdag.job_queue (job_id,run_id,cancel_requested) VALUES ($1,$2,true)', [jobId,runId]);
    await expect(executeJob(jobId, { existingRunId: runId })).rejects.toThrow('canceled');
    await expect(rerunJobFromStep(jobId, 'echo', { existingRunId: runId })).rejects.toThrow('canceled');
    expect((await client.query('SELECT status,started_at FROM kdag.job_runs WHERE id=$1', [runId])).rows[0]).toEqual({ status, started_at: null });
    expect((await client.query('SELECT id FROM kdag.job_steps WHERE job_run_id=$1', [runId])).rows).toHaveLength(0);
  });

  it.each(['running', 'completed', 'failed', 'canceled'])('does not restart a run already marked %s', async status => {
    const jobId = await newJob();
    await executeJob(jobId);
    const runId = await newRun(jobId, status);
    await expect(executeJob(jobId, { existingRunId: runId })).rejects.toThrow('canceled');
    await expect(rerunJobFromStep(jobId, 'echo', { existingRunId: runId })).rejects.toThrow('canceled');
    expect((await client.query('SELECT status,started_at FROM kdag.job_runs WHERE id=$1', [runId])).rows[0]).toEqual({ status, started_at: null });
    expect((await client.query('SELECT id FROM kdag.job_steps WHERE job_run_id=$1', [runId])).rows).toHaveLength(0);
  });
});
