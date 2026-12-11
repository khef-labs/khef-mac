import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import Fastify, { type FastifyInstance } from 'fastify';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;
import { cancelJobProcess, claimNextQueuedJob, ensureLegacyMapReduceSteps, handoffQueuedRetry, recoverInterruptedJobRuns, registerJobChild, reserveActiveJob } from '../../src/services/kdag-executor';
import promptJobRoutes from '../../src/routes/kdag-jobs';

describe('Kdag restart recovery', () => {
  let client: Client;
  let app: FastifyInstance;
  let jobId: string;
  let runId: string;

  beforeAll(async () => {
    app = Fastify();
    app.register(promptJobRoutes, { prefix: '/api/prompt' });
    await app.ready();
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    const assistantId = (await client.query("SELECT id FROM assistants WHERE handle = 'claude-code'")).rows[0].id;
    const jobTypeId = (await client.query("SELECT id FROM kdag.job_types WHERE key = 'session_summary'")).rows[0].id;
    jobId = (await client.query(
      'INSERT INTO kdag.jobs (job_type_id, assistant_id) VALUES ($1, $2) RETURNING id',
      [jobTypeId, assistantId]
    )).rows[0].id;
    runId = (await client.query(
      "INSERT INTO kdag.job_runs (job_id, status, inflight_retry_safe) VALUES ($1, 'running', true) RETURNING id",
      [jobId]
    )).rows[0].id;
  });

  afterAll(async () => {
    if (jobId) await client.query('DELETE FROM kdag.jobs WHERE id = $1', [jobId]);
    await client?.end();
    await app?.close();
  });

  it('queues the interrupted run once and preserves its identity across repeated startups', async () => {
    await recoverInterruptedJobRuns();
    await recoverInterruptedJobRuns();
    const run = await client.query('SELECT status, error FROM kdag.job_runs WHERE id = $1', [runId]);
    expect(run.rows[0]).toEqual({ status: 'failed', error: 'Server restarted during execution' });
    const queue = await client.query('SELECT run_id, is_retry FROM kdag.job_queue WHERE job_id = $1', [jobId]);
    expect(queue.rows).toEqual([{ run_id: runId, is_retry: true }]);

    const claimed = await Promise.all([claimNextQueuedJob(), claimNextQueuedJob()]);
    expect(claimed.filter(Boolean)).toHaveLength(1);
    expect(claimed.find(Boolean)?.run_id).toBe(runId);
    // A crash after claim leaves the row durable; startup releases the claim.
    await recoverInterruptedJobRuns();
    expect((await claimNextQueuedJob())?.run_id).toBe(runId);
  });

  it('creates missing legacy batch and synthesis rows while keeping completed work', async () => {
    await client.query(
      `INSERT INTO kdag.job_steps (job_run_id, step_index, step_type, status, output_text)
       VALUES ($1, 0, 'batch_summary', 'completed', 'done')`, [runId]
    );
    await ensureLegacyMapReduceSteps(runId, ['first', 'second', 'third'], 'prompt');
    await ensureLegacyMapReduceSteps(runId, ['first', 'second', 'third'], 'prompt');
    const steps = await client.query(
      'SELECT step_index, step_type, status, output_text FROM kdag.job_steps WHERE job_run_id = $1 ORDER BY step_index',
      [runId]
    );
    expect(steps.rows).toEqual([
      { step_index: 0, step_type: 'batch_summary', status: 'completed', output_text: 'done' },
      { step_index: 1, step_type: 'batch_summary', status: 'pending', output_text: null },
      { step_index: 2, step_type: 'batch_summary', status: 'pending', output_text: null },
      { step_index: 3, step_type: 'synthesis', status: 'pending', output_text: null },
    ]);
  });

  it('recovers one target after a manual retry is interrupted', async () => {
    await client.query('DELETE FROM kdag.job_queue WHERE job_id = $1', [jobId]);
    const placeholder = (await client.query(
      "INSERT INTO kdag.job_runs (job_id, status) VALUES ($1, 'queued') RETURNING id", [jobId]
    )).rows[0].id as string;
    const queued = (await client.query(
      'INSERT INTO kdag.job_queue (job_id, run_id, is_retry) VALUES ($1, $2, true) RETURNING id',
      [jobId, placeholder]
    )).rows[0].id as string;
    await client.query("UPDATE kdag.job_runs SET error = 'Original failure' WHERE id = $1", [runId]);
    await handoffQueuedRetry(queued, placeholder, runId);
    await recoverInterruptedJobRuns();
    expect((await claimNextQueuedJob())?.run_id).toBe(runId);
    await client.query('UPDATE kdag.job_queue SET manual_retry_claimed = false WHERE id = $1', [queued]);
    await client.query("UPDATE kdag.job_runs SET status = 'running', error = NULL, inflight_retry_safe = true WHERE id = $1", [runId]);
    await recoverInterruptedJobRuns();
    const rows = await client.query('SELECT run_id, is_retry FROM kdag.job_queue WHERE job_id = $1', [jobId]);
    expect(rows.rows).toEqual([{ run_id: runId, is_retry: true }]);
  });

  it('preserves an explicit manual retry of a previously unsafe failure before execution starts', async () => {
    await client.query('DELETE FROM kdag.job_queue WHERE job_id = $1', [jobId]);
    const unsafeRunId = (await client.query(
      `INSERT INTO kdag.job_runs (job_id, status, error)
       VALUES ($1, 'failed', 'Server restarted during an unverified or side-effecting step; review before retry') RETURNING id`,
      [jobId]
    )).rows[0].id as string;
    const placeholder = (await client.query(
      "INSERT INTO kdag.job_runs (job_id, status) VALUES ($1, 'queued') RETURNING id", [jobId]
    )).rows[0].id as string;
    const queued = (await client.query(
      'INSERT INTO kdag.job_queue (job_id, run_id, is_retry, claimed_at) VALUES ($1, $2, true, NOW()) RETURNING id',
      [jobId, placeholder]
    )).rows[0].id as string;
    await handoffQueuedRetry(queued, placeholder, unsafeRunId);
    await recoverInterruptedJobRuns();
    expect((await claimNextQueuedJob())?.run_id).toBe(unsafeRunId);
  });

  it('leaves an unverified or side-effecting run failed for review', async () => {
    const unsafeRunId = (await client.query(
      "INSERT INTO kdag.job_runs (job_id, status) VALUES ($1, 'running') RETURNING id", [jobId]
    )).rows[0].id as string;
    await client.query(
      'INSERT INTO kdag.job_queue (job_id, run_id, is_retry, claimed_at) VALUES ($1, $2, true, NOW())',
      [jobId, unsafeRunId]
    );
    await recoverInterruptedJobRuns();
    const state = (await client.query(
      'SELECT status, error FROM kdag.job_runs WHERE id = $1', [unsafeRunId]
    )).rows[0];
    expect(state.status).toBe('failed');
    expect(state.error).toMatch(/review before retry/);
    const queue = await client.query('SELECT id FROM kdag.job_queue WHERE run_id = $1', [unsafeRunId]);
    expect(queue.rows).toHaveLength(0);
    expect((await claimNextQueuedJob())?.run_id).not.toBe(unsafeRunId);
  });

  it('cancels a claimed running run through the running path', async () => {
    await client.query('DELETE FROM kdag.job_queue WHERE job_id = $1', [jobId]);
    const runningRunId = (await client.query(
      "INSERT INTO kdag.job_runs (job_id, status) VALUES ($1, 'running') RETURNING id", [jobId]
    )).rows[0].id as string;
    await client.query(
      'INSERT INTO kdag.job_queue (job_id, run_id, claimed_at) VALUES ($1, $2, NOW())',
      [jobId, runningRunId]
    );
    const response = await app.inject({ method: 'POST', url: `/api/prompt/job/${jobId}/cancel` });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ canceled: true, run_id: runningRunId, was_queued: false });
    const run = (await client.query('SELECT status, error FROM kdag.job_runs WHERE id = $1', [runningRunId])).rows[0];
    expect(run).toEqual({ status: 'failed', error: 'Canceled by user' });
  });

  it.each(['queued', 'failed'])('accepts cancellation during a claimed %s run before it starts', async status => {
    await client.query('DELETE FROM kdag.job_queue WHERE job_id = $1', [jobId]);
    const queuedRunId = (await client.query(
      "INSERT INTO kdag.job_runs (job_id, status, error) VALUES ($1, $2, 'Server restarted during execution') RETURNING id", [jobId, status]
    )).rows[0].id as string;
    await client.query(
      'INSERT INTO kdag.job_queue (job_id, run_id, claimed_at) VALUES ($1, $2, NOW())',
      [jobId, queuedRunId]
    );
    const response = await app.inject({ method: 'POST', url: `/api/prompt/job/${jobId}/cancel` });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ canceled: true, run_id: queuedRunId, was_queued: false });
    const state = (await client.query(
      'SELECT status, error FROM kdag.job_runs WHERE id = $1', [queuedRunId]
    )).rows[0];
    expect(state).toEqual({ status: 'failed', error: 'Canceled by user' });
    const queue = (await client.query(
      'SELECT cancel_requested FROM kdag.job_queue WHERE run_id = $1', [queuedRunId]
    )).rows[0];
    expect(queue.cancel_requested).toBe(true);
  });

  it('does not revive a safe running job if restart follows the cancel flag before the status write', async () => {
    await client.query('DELETE FROM kdag.job_queue WHERE job_id = $1', [jobId]);
    const runningRunId = (await client.query(
      "INSERT INTO kdag.job_runs (job_id, status, inflight_retry_safe) VALUES ($1, 'running', true) RETURNING id",
      [jobId]
    )).rows[0].id as string;
    await client.query(
      'INSERT INTO kdag.job_queue (job_id, run_id, claimed_at, cancel_requested) VALUES ($1, $2, NOW(), true)',
      [jobId, runningRunId]
    );
    await recoverInterruptedJobRuns();
    const state = (await client.query(
      'SELECT status, error FROM kdag.job_runs WHERE id = $1', [runningRunId]
    )).rows[0];
    expect(state).toEqual({ status: 'failed', error: 'Canceled by user' });
    expect((await client.query('SELECT id FROM kdag.job_queue WHERE run_id = $1', [runningRunId])).rows).toHaveLength(0);
  });

  it.each(['before child registration', 'after child registration'])(
    'terminates a real child when canceled %s', async timing => {
      await client.query('DELETE FROM kdag.job_queue WHERE job_id = $1', [jobId]);
      const runningRunId = (await client.query(
        "INSERT INTO kdag.job_runs (job_id, status) VALUES ($1, 'running') RETURNING id", [jobId]
      )).rows[0].id as string;
      await client.query(
        'INSERT INTO kdag.job_queue (job_id, run_id, claimed_at) VALUES ($1, $2, NOW())',
        [jobId, runningRunId]
      );
      const release = reserveActiveJob(jobId, runningRunId);
      const child = spawn('sleep', ['30']);
      const exited = once(child, 'exit');
      try {
        if (timing === 'after child registration') registerJobChild(jobId, child);
        const response = await app.inject({ method: 'POST', url: `/api/prompt/job/${jobId}/cancel` });
        expect(response.statusCode).toBe(200);
        if (timing === 'before child registration') registerJobChild(jobId, child);
        const [, signal] = await exited;
        expect(signal).toBe('SIGKILL');
      } finally {
        child.kill('SIGKILL');
        release();
      }
    }
  );

  it('force kills a child that ignores SIGTERM', async () => {
    const release = reserveActiveJob(jobId, runId);
    const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const exited = once(child, 'exit');
    try {
      await once(child.stdout!, 'data');
      registerJobChild(jobId, child);
      expect(cancelJobProcess(jobId)).toBe(true);
      const [, signal] = await exited;
      expect(signal).toBe('SIGKILL');
    } finally {
      child.kill('SIGKILL');
      release();
    }
  }, 12_000);

  it('kills the process group including a descendant that ignores SIGTERM', async () => {
    const heartbeat = join(tmpdir(), `kdag-child-${randomUUID()}`);
    const descendantCode = `process.on('SIGTERM', () => {}); setInterval(() => require('fs').writeFileSync(${JSON.stringify(heartbeat)}, String(Date.now())), 50)`;
    const leaderCode = `const { spawn } = require('child_process'); spawn(process.execPath, ['-e', ${JSON.stringify(descendantCode)}], { stdio: 'ignore' }); console.log('ready'); setInterval(() => {}, 1000)`;
    const release = reserveActiveJob(jobId, runId);
    const leader = spawn(process.execPath, ['-e', leaderCode], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    try {
      await once(leader.stdout!, 'data');
      await vi.waitFor(async () => expect(await readFile(heartbeat, 'utf8')).toBeTruthy());
      registerJobChild(jobId, leader);
      const exited = once(leader, 'exit');
      cancelJobProcess(jobId);
      await exited;
      await new Promise(resolve => setTimeout(resolve, 250));
      const stoppedAt = await readFile(heartbeat, 'utf8');
      await new Promise(resolve => setTimeout(resolve, 250));
      expect(await readFile(heartbeat, 'utf8')).toBe(stoppedAt);
    } finally {
      if (leader.pid) {
        try { process.kill(-leader.pid, 'SIGKILL'); } catch { /* already exited */ }
      }
      await unlink(heartbeat).catch(() => {});
      release();
    }
  }, 15_000);
});
