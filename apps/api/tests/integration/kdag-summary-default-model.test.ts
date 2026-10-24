import { describe, it, expect, beforeAll, afterAll, beforeEach, vi, type Mock } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import crypto from 'node:crypto';
import { setupTestDb, TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

// The routes/services must never actually spawn the claude CLI in tests — mock
// the executor's run entry points while keeping the rest of the module real.
// hasPoolCapacity is forced true so the direct-start path is always taken; on
// that path the model the route resolved is visible as executeJob's opts.model
// (the real executeJob creates the run row from it).
vi.mock('../../src/services/kdag-executor', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/kdag-executor')>();
  return {
    ...actual,
    executeJob: vi.fn(async () => 'mock-run-id'),
    retryJobRun: vi.fn(async () => {}),
    rerunJobFromStep: vi.fn(async () => {}),
    hasPoolCapacity: () => true,
  };
});

import kdagJobsRoutes from '../../src/routes/kdag-jobs';
import { executeJob } from '../../src/services/kdag-executor';
import { createAndRunKdagJobFromRequest, resolveSummaryModelFallback } from '../../src/services/task-runner/job-request';
import { clearSettingsCache } from '../../src/services/settings';

// summary-default-model-setting: when a session_summary job is launched without
// an explicit model AND the job's assistant is claude-code, the run falls back
// to the summary.defaultModel setting. Explicit request models win; blank
// setting preserves the CLI-default behavior; non-summary and non-claude jobs
// are never affected.

const SETTING_MODEL = 'claude-test-model[1m]';
const executeJobMock = executeJob as unknown as Mock;

describe('summary.defaultModel fallback on kdag run creation', () => {
  let app: FastifyInstance;
  let client: Client;
  let assistantId: string;
  let codexExists = false;
  const sessionUuids: string[] = [];
  const promptStubsCreated: string[] = [];

  async function ensurePromptStub(handle: string) {
    const existing = await client.query(`SELECT id FROM prompts WHERE handle = $1`, [handle]);
    if (existing.rowCount === 0) {
      await client.query(
        `INSERT INTO prompts (handle, title, content) VALUES ($1, $2, 'stub prompt for tests')`,
        [handle, `${handle} test stub`]
      );
      promptStubsCreated.push(handle);
    }
  }

  async function setSummaryDefaultModel(value: string) {
    await client.query(
      `INSERT INTO settings (key, value, value_type) VALUES ('summary.defaultModel', $1, 'string')
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [value]
    );
    clearSettingsCache();
  }

  async function setCodexDefaultModel(value: string) {
    await client.query(
      `INSERT INTO settings (key, value, value_type) VALUES ('summary.codexDefaultModel', $1, 'string')
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [value]
    );
    clearSettingsCache();
  }

  /** Insert a session with two chunks so full-mode summary creation succeeds. */
  async function newSessionWithChunks(label: string): Promise<string> {
    const fileUuid = crypto.randomUUID();
    sessionUuids.push(fileUuid);
    const res = await client.query<{ id: string }>(
      `INSERT INTO sessions (id, assistant_id, file_path, status)
       VALUES ($1, $2, $3, 'active') RETURNING id`,
      [fileUuid, assistantId, `/tmp/test-summary-model-${label}-${fileUuid}.jsonl`]
    );
    const dbId = res.rows[0].id;
    for (let i = 0; i < 2; i++) {
      await client.query(
        `INSERT INTO session_chunks (session_id, chunk_index, content, message_count)
         VALUES ($1, $2, $3, 1)`,
        [dbId, i, `User: message ${i}\n\nAssistant: reply ${i}`]
      );
    }
    return dbId;
  }

  async function createSummaryJob(sessionDbId: string, extra: Record<string, unknown> = {}): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/kdag/job',
      payload: { job_type: 'session_summary', session_id: sessionDbId, mode: 'full', ...extra },
    });
    expect(res.statusCode).toBe(201);
    return JSON.parse(res.payload).job.id;
  }

  /** POST /job/:id/run and return the model the route handed to executeJob. */
  async function runJobAndGetModel(jobId: string, body: Record<string, unknown> = {}): Promise<string | undefined> {
    const res = await app.inject({ method: 'POST', url: `/api/kdag/job/${jobId}/run`, payload: body });
    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.payload).status).toBe('started');
    const call = executeJobMock.mock.calls.at(-1);
    expect(call?.[0]).toBe(jobId);
    return call?.[1]?.model;
  }

  beforeAll(async () => {
    await setupTestDb();
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();

    const a = await client.query<{ id: string }>("SELECT id FROM assistants WHERE handle = 'claude-code'");
    assistantId = a.rows[0].id;
    const cx = await client.query("SELECT id FROM assistants WHERE handle = 'codex-cli'");
    codexExists = (cx.rowCount ?? 0) > 0;

    await ensurePromptStub('summarize-session');
    await ensurePromptStub('summarize-session-chunk');

    app = Fastify();
    await app.register(kdagJobsRoutes, { prefix: '/api/kdag' });
    await app.ready();
  });

  beforeEach(() => {
    executeJobMock.mockClear();
  });

  afterAll(async () => {
    await setSummaryDefaultModel('');
    if (sessionUuids.length > 0) {
      await client.query(
        `DELETE FROM kdag.jobs WHERE id IN (
           SELECT ji.job_id FROM kdag.job_inputs ji
           JOIN sessions s ON s.id = ji.ref_id
           WHERE ji.ref_type = 'session' AND s.id = ANY($1::text[])
         )`,
        [sessionUuids]
      );
      await client.query('DELETE FROM sessions WHERE id = ANY($1::text[])', [sessionUuids]);
    }
    for (const handle of promptStubsCreated) {
      await client.query('DELETE FROM prompts WHERE handle = $1', [handle]);
    }
    await app.close();
    await client.end();
  });

  it('applies the setting to a session_summary run launched with no model', async () => {
    await setSummaryDefaultModel(SETTING_MODEL);
    const sessionDbId = await newSessionWithChunks('fallback');
    const jobId = await createSummaryJob(sessionDbId);
    expect(await runJobAndGetModel(jobId, {})).toBe(SETTING_MODEL);
  });

  it('lets an explicit request model win over the setting', async () => {
    await setSummaryDefaultModel(SETTING_MODEL);
    const sessionDbId = await newSessionWithChunks('explicit');
    const jobId = await createSummaryJob(sessionDbId);
    expect(await runJobAndGetModel(jobId, { model: 'claude-explicit-pick' })).toBe('claude-explicit-pick');
  });

  it('uses Sonnet when the setting is blank', async () => {
    await setSummaryDefaultModel('');
    const sessionDbId = await newSessionWithChunks('blank');
    const jobId = await createSummaryJob(sessionDbId);
    expect(await runJobAndGetModel(jobId, {})).toBe('sonnet');
  });

  it('does not apply the setting to non-summary jobs', async () => {
    await setSummaryDefaultModel(SETTING_MODEL);
    const res = await app.inject({
      method: 'POST',
      url: '/api/kdag/job',
      payload: { job_type: 'custom', prompt_text: 'say hello' },
    });
    expect(res.statusCode).toBe(201);
    const jobId = JSON.parse(res.payload).job.id;
    expect(await runJobAndGetModel(jobId, {})).toBeUndefined();
    await client.query('DELETE FROM kdag.jobs WHERE id = $1', [jobId]);
  });

  it('uses the Codex default for Codex summary jobs', async () => {
    expect(codexExists).toBe(true); // codex-cli is seeded by migrations
    await setSummaryDefaultModel(SETTING_MODEL);
    await setCodexDefaultModel('gpt-6-astra');
    const sessionDbId = await newSessionWithChunks('codex');
    const jobId = await createSummaryJob(sessionDbId, { assistant_handle: 'codex-cli' });
    expect(await runJobAndGetModel(jobId, {})).toBe('gpt-6-astra');
  });

  it('lets an explicit Codex model win over the Codex default', async () => {
    await setCodexDefaultModel('gpt-6.1-sol');
    const sessionDbId = await newSessionWithChunks('codex-explicit');
    const jobId = await createSummaryJob(sessionDbId, { assistant_handle: 'codex-cli' });
    expect(await runJobAndGetModel(jobId, { model: 'gpt-6-astra' })).toBe('gpt-6-astra');
  });

  it('resolveSummaryModelFallback uses Sonnet for whitespace-only settings', async () => {
    await setSummaryDefaultModel('   ');
    const sessionDbId = await newSessionWithChunks('whitespace');
    const jobId = await createSummaryJob(sessionDbId);
    expect(await resolveSummaryModelFallback(jobId)).toBe('sonnet');
  });

  it('applies the setting on the createAndRun path and persists it on the run row', async () => {
    await setSummaryDefaultModel(SETTING_MODEL);
    const sessionDbId = await newSessionWithChunks('create-and-run');
    const created = await createAndRunKdagJobFromRequest({
      job_type: 'session_summary',
      session_id: sessionDbId,
      mode: 'full',
    });
    expect(created.status).toBe('started');
    // createAndRun pre-creates the run row itself, so the resolved model is
    // asserted straight off the database here.
    const run = await client.query<{ model: string | null }>(
      `SELECT model FROM kdag.job_runs WHERE job_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [created.jobId]
    );
    expect(run.rows[0]?.model).toBe(SETTING_MODEL);
    // And the same resolved model is handed to the executor.
    expect(executeJobMock.mock.calls.at(-1)?.[1]?.model).toBe(SETTING_MODEL);
  });
});
