import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { TEST_DATABASE_URL } from '../setup';

vi.mock('../../src/services/gemini', () => ({
  generateContent: vi.fn(),
  checkGeminiStatus: vi.fn(),
}));

process.env.DATABASE_URL = TEST_DATABASE_URL;
import { generateContent } from '../../src/services/gemini';
import { reserveActiveJob, runPrompt } from '../../src/services/kdag-executor';
import promptJobRoutes from '../../src/routes/kdag-jobs';

describe('Gemini cancellation', () => {
  let client: Client;
  let app: FastifyInstance;
  let jobId: string;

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
  });

  afterAll(async () => {
    if (jobId) await client.query('DELETE FROM kdag.jobs WHERE id = $1', [jobId]);
    await client?.end();
    await app?.close();
  });

  it('aborts the request and fences later work when a delayed response arrives', async () => {
    const runId = (await client.query(
      "INSERT INTO kdag.job_runs (job_id, status) VALUES ($1, 'running') RETURNING id", [jobId]
    )).rows[0].id as string;
    await client.query(
      'INSERT INTO kdag.job_queue (job_id, run_id, claimed_at) VALUES ($1, $2, NOW())',
      [jobId, runId]
    );
    const release = reserveActiveJob(jobId, runId);
    let resolveResponse!: (value: any) => void;
    const delayed = new Promise<any>(resolve => { resolveResponse = resolve; });
    vi.mocked(generateContent).mockImplementation((() => delayed) as any);
    let nextStepRan = false;
    try {
      const run = runPrompt({ jobRunId: runId, backend: 'gemini', promptText: 'summarize' })
        .then(() => { nextStepRan = true; });
      await vi.waitFor(() => expect(generateContent).toHaveBeenCalled());
      const signal = vi.mocked(generateContent).mock.calls.at(-1)?.[1]?.signal;
      const response = await app.inject({ method: 'POST', url: `/api/prompt/job/${jobId}/cancel` });
      expect(response.statusCode).toBe(200);
      expect(signal?.aborted).toBe(true);
      resolveResponse({ response: 'late answer', inputTokens: 1, outputTokens: 1 });
      await expect(run).rejects.toThrow('Job canceled or no longer running');
      expect(nextStepRan).toBe(false);
      const state = (await client.query('SELECT status FROM kdag.job_runs WHERE id = $1', [runId])).rows[0];
      expect(state.status).toBe('failed');
    } finally {
      resolveResponse({ response: 'late answer', inputTokens: 1, outputTokens: 1 });
      release();
    }
  });
});
