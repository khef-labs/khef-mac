import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import crypto from 'node:crypto';
import { setupTestDb, TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

// Import the route module AFTER setting DATABASE_URL so the lazy db pool
// connects to the test DB.
import kdagJobsRoutes from '../../src/routes/kdag-jobs';

// Validates POST /api/kdag/job/plan — the dry run for a job request:
//   - reports the session_chunks a session_summary run would include, per mode
//   - reports the map_reduce batch count from the definition's step config
//   - surfaces the same 400s as the real create ("nothing new", "no summary")
//   - never creates a kdag.jobs row
//
// The test DB is migration-only (no seeds), so the session-summary definition,
// its map_reduce step, and the prompt templates are stubbed when absent.

const CHUNK_SIZE = 50_000;
const THRESHOLD = 100_000;

describe('POST /api/kdag/job/plan', () => {
  let app: FastifyInstance;
  let client: Client;
  let assistantId: string;
  let jobTypeId: number;
  const sessionUuids: string[] = [];
  const createdPromptHandles: string[] = [];
  let weCreatedDefinitionStub = false;
  let weCreatedStepStub = false;
  let weCreatedVerifyStub = false;
  let verifyMaxInputChars = 0;

  /**
   * Make sure the definition has a size-gated prompt step after the map_reduce
   * step (the seeded `verify` step, or a stub shaped like it). Records its cap
   * so the size-gate tests can pick transcript sizes on either side of it.
   */
  async function ensureSizeGatedVerifyStep() {
    const def = await client.query<{ id: string }>(
      `SELECT id FROM kdag.job_definitions WHERE key = 'session-summary' LIMIT 1`
    );
    const defId = def.rows[0].id;
    const existing = await client.query<{ config: Record<string, unknown> }>(
      `SELECT config FROM kdag.job_definition_steps
        WHERE definition_id = $1 AND step_type = 'prompt' AND (config->>'max_input_chars') IS NOT NULL
        ORDER BY step_index LIMIT 1`,
      [defId]
    );
    if (existing.rowCount && typeof existing.rows[0].config.max_input_chars === 'number') {
      verifyMaxInputChars = existing.rows[0].config.max_input_chars as number;
      return;
    }
    verifyMaxInputChars = 150_000;
    await client.query(
      `INSERT INTO kdag.job_definition_steps
         (definition_id, step_index, key, name, step_type, prompt_handle, input_source, input_config, config)
       VALUES ($1, 1, 'verify', 'Verify', 'prompt', 'verify-session-summary', 'template', $2::jsonb, $3::jsonb)`,
      [
        defId,
        JSON.stringify({ template: '<previous_summary>\n{{job_input.existing_summary}}\n</previous_summary>\n\n<transcript>\n{{job_input.transcript}}\n</transcript>\n\n<draft_summary>\n{{step.summarize}}\n</draft_summary>' }),
        JSON.stringify({ max_input_chars: verifyMaxInputChars, passthrough_step: 'summarize' }),
      ]
    );
    weCreatedVerifyStub = true;
  }

  async function ensurePrompt(handle: string) {
    const existing = await client.query(`SELECT 1 FROM prompts WHERE handle = $1 LIMIT 1`, [handle]);
    if (existing.rowCount === 0) {
      await client.query(
        `INSERT INTO prompts (handle, title, content) VALUES ($1, $2, $3)`,
        [handle, `${handle} test stub`, `stub for ${handle}: {{transcript}}`]
      );
      createdPromptHandles.push(handle);
    }
  }

  async function ensureDefinitionWithMapReduceStep() {
    let def = await client.query<{ id: string }>(
      `SELECT id FROM kdag.job_definitions WHERE key = 'session-summary' LIMIT 1`
    );
    if (def.rowCount === 0) {
      def = await client.query<{ id: string }>(
        `INSERT INTO kdag.job_definitions (key, name, description, is_system)
         VALUES ('session-summary', 'Session Summary', 'Test stub', true) RETURNING id`
      );
      weCreatedDefinitionStub = true;
    }
    const defId = def.rows[0].id;
    const step = await client.query(
      `SELECT 1 FROM kdag.job_definition_steps WHERE definition_id = $1 AND step_type = 'map_reduce' LIMIT 1`,
      [defId]
    );
    if (step.rowCount === 0) {
      await client.query(
        `INSERT INTO kdag.job_definition_steps
           (definition_id, step_index, key, name, step_type, input_source, input_config, config)
         VALUES ($1, 0, 'summarize', 'Summarize', 'map_reduce', 'job_input',
                 '{"input_type": "transcript"}'::jsonb, $2::jsonb)`,
        [defId, JSON.stringify({ chunk_size: CHUNK_SIZE, threshold: THRESHOLD })]
      );
      weCreatedStepStub = true;
    }
  }

  async function newSession(label: string): Promise<string> {
    const id = crypto.randomUUID();
    sessionUuids.push(id);
    await client.query(
      `INSERT INTO sessions (id, assistant_id, file_path, status, nickname)
       VALUES ($1, $2, $3, 'active', $4)`,
      [id, assistantId, `/tmp/test-plan-${label}-${id}.jsonl`, label]
    );
    return id;
  }

  async function addChunks(sessionId: string, contents: string[], startIndex = 0) {
    for (let i = 0; i < contents.length; i++) {
      await client.query(
        `INSERT INTO session_chunks (session_id, chunk_index, content) VALUES ($1, $2, $3)`,
        [sessionId, startIndex + i, contents[i]]
      );
    }
  }

  /** Land a live current snapshot covering `chunkCount` chunks. */
  // Incremental mode rejects an incomplete current snapshot, so the default
  // content passes validateSessionSummaryOutput.
  const COMPLETE_SUMMARY = 'Session coverage: unknown\n### Nickname / Date\ntest\n### Primary Request & Intent\nprevious summary body\n### Current State / Handoff\nprevious summary body\n### Next Steps\nContinue testing.\n### Files Modified\nNone.';
  async function insertCurrentSnapshot(sessionId: string, chunkCount: number, content = COMPLETE_SUMMARY) {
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
      [sessionId, run.rows[0].id, content, chunkCount]
    );
    await client.query(
      `INSERT INTO session_summaries (session_id, current_snapshot_id)
       VALUES ($1, $2)
       ON CONFLICT (session_id) DO UPDATE SET current_snapshot_id = EXCLUDED.current_snapshot_id`,
      [sessionId, snap.rows[0].id]
    );
  }

  async function countJobs(): Promise<number> {
    const r = await client.query<{ n: string }>(`SELECT COUNT(*)::text AS n FROM kdag.jobs`);
    return Number(r.rows[0].n);
  }

  async function plan(payload: Record<string, unknown>) {
    return app.inject({ method: 'POST', url: '/api/kdag/job/plan', payload });
  }

  beforeAll(async () => {
    await setupTestDb();

    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();

    const a = await client.query<{ id: string }>("SELECT id FROM assistants WHERE handle = 'claude-code'");
    assistantId = a.rows[0].id;
    const jt = await client.query<{ id: number }>("SELECT id FROM kdag.job_types WHERE key = 'session_summary'");
    jobTypeId = jt.rows[0].id;

    for (const h of ['summarize-session', 'update-session-summary', 'summarize-session-chunk', 'verify-session-summary']) {
      await ensurePrompt(h);
    }
    await ensureDefinitionWithMapReduceStep();
    await ensureSizeGatedVerifyStep();

    app = Fastify();
    await app.register(kdagJobsRoutes, { prefix: '/api/kdag' });
    await app.ready();
  });

  afterAll(async () => {
    if (sessionUuids.length > 0) {
      await client.query('DELETE FROM sessions WHERE id = ANY($1::text[])', [sessionUuids]);
    }
    if (createdPromptHandles.length > 0) {
      await client.query('DELETE FROM prompts WHERE handle = ANY($1::text[])', [createdPromptHandles]);
    }
    if (weCreatedVerifyStub) {
      await client.query(
        `DELETE FROM kdag.job_definition_steps WHERE key = 'verify'
           AND definition_id = (SELECT id FROM kdag.job_definitions WHERE key = 'session-summary')`
      );
    }
    if (weCreatedStepStub) {
      await client.query(
        `DELETE FROM kdag.job_definition_steps WHERE key = 'summarize'
           AND definition_id = (SELECT id FROM kdag.job_definitions WHERE key = 'session-summary')`
      );
    }
    if (weCreatedDefinitionStub) {
      await client.query(`DELETE FROM kdag.job_definitions WHERE key = 'session-summary'`);
    }
    await app.close();
    await client.end();
  });

  it('reports the exact current-summary validation failures during preflight', async () => {
    const sid = await newSession('invalid-summary');
    await addChunks(sid, ['first exchange', 'second exchange']);
    await insertCurrentSnapshot(sid, 1);
    await client.query('UPDATE session_summary_snapshots SET content = $1 WHERE session_id = $2', ['Old summary body', sid]);
    const before = await countJobs();

    const res = await plan({ job_type: 'session_summary', session_id: sid, mode: 'incremental' });
    expect(res.statusCode).toBe(409);
    const { error } = res.json();
    expect(error).toContain('missing the required "Session coverage:" coverage line at the start');
    expect(error).toContain('missing "Current State / Handoff" section');
    expect(error).toContain('missing "Next Steps" section');
    expect(error).toContain('missing "Files Modified" section');
    expect(error).toContain('saved snapshots checked (1, newest first, up to 30)');
    expect(error).toContain('generate a full summary');
    expect(await countJobs()).toBe(before);
  });

  it('full mode on a short session: all chunks, one single-pass call, no job created', async () => {
    const sid = await newSession('short');
    await addChunks(sid, ['first exchange', 'second exchange', 'third exchange']);
    const before = await countJobs();

    const res = await plan({ job_type: 'session_summary', session_id: sid, mode: 'full' });
    expect(res.statusCode).toBe(200);
    const { plan: p } = JSON.parse(res.payload);

    expect(p.job_type).toBe('session_summary');
    expect(p.definition_key).toBe('session-summary');
    expect(p.mode).toBe('full');
    expect(p.session).toEqual({ id: sid, nickname: 'short' });
    expect(p.existing_summary).toBe(false);
    expect(p.input_chunks).toEqual({ offset: 0, count: 3, total: 3 });
    expect(p.consolidate_sources).toBeNull();
    expect(p.transcript_chars).toBeGreaterThan(0);
    expect(p.map_reduce).toMatchObject({
      step_key: 'summarize',
      threshold: THRESHOLD,
      chunk_size: CHUNK_SIZE,
      below_threshold: true,
      batch_count: 1,
      llm_calls: 1,
    });
    expect(p.inputs.map((i: { type: string }) => i.type)).toEqual(
      expect.arrayContaining(['prompt', 'transcript', 'summary_input_chunk_count', 'chunk_prompt'])
    );

    expect(await countJobs()).toBe(before);
  });

  it('reports the size-gated verify step as runnable on a short session', async () => {
    const sid = await newSession('gate-short');
    await addChunks(sid, ['a short exchange']);

    const res = await plan({ job_type: 'session_summary', session_id: sid, mode: 'full' });
    expect(res.statusCode).toBe(200);
    const { plan: p } = JSON.parse(res.payload);

    const gate = p.size_gated_steps.find((s: { step_key: string }) => s.step_key === 'verify');
    expect(gate).toBeDefined();
    expect(gate.max_input_chars).toBe(verifyMaxInputChars);
    expect(gate.passthrough_step).toBe('summarize');
    expect(gate.would_skip).toBe(false);
    // The rendered template is the transcript plus the fixed tag scaffolding;
    // it must be at least as long as the transcript itself.
    expect(gate.known_input_chars).toBeGreaterThanOrEqual(p.transcript_chars);
    expect(gate.known_input_chars).toBeLessThanOrEqual(gate.max_input_chars);
  });

  it('flags the size-gated verify step as skipped when the transcript alone exceeds its cap', async () => {
    const sid = await newSession('gate-long');
    const chunk = 'x'.repeat(50_000);
    await addChunks(sid, Array.from({ length: Math.ceil(verifyMaxInputChars / 50_000) + 1 }, () => chunk));

    const res = await plan({ job_type: 'session_summary', session_id: sid, mode: 'full' });
    expect(res.statusCode).toBe(200);
    const { plan: p } = JSON.parse(res.payload);

    const gate = p.size_gated_steps.find((s: { step_key: string }) => s.step_key === 'verify');
    expect(gate).toBeDefined();
    expect(gate.known_input_chars).toBeGreaterThan(gate.max_input_chars);
    expect(gate.would_skip).toBe(true);
  });

  it('full mode on a long session reports the fan-out batch count', async () => {
    const sid = await newSession('long');
    // Three 60k-char chunks → ~180k transcript, well over the 100k threshold.
    // Double newlines give splitIntoBatches boundaries to split on.
    const big = Array.from({ length: 30 }, (_, i) => `paragraph ${i} `.padEnd(2000, 'x')).join('\n\n');
    await addChunks(sid, [big, big, big]);

    const res = await plan({ job_type: 'session_summary', session_id: sid, mode: 'full' });
    expect(res.statusCode).toBe(200);
    const { plan: p } = JSON.parse(res.payload);

    expect(p.input_chunks).toEqual({ offset: 0, count: 3, total: 3 });
    expect(p.transcript_chars).toBeGreaterThan(THRESHOLD);
    expect(p.map_reduce.below_threshold).toBe(false);
    expect(p.map_reduce.batch_count).toBeGreaterThanOrEqual(3);
    // Greedy paragraph packing never needs fewer batches than a pure char split.
    expect(p.map_reduce.batch_count).toBeGreaterThanOrEqual(Math.ceil(p.transcript_chars / CHUNK_SIZE));
    expect(p.map_reduce.llm_calls).toBe(p.map_reduce.batch_count + 1);
  });

  it('full mode on a session that already has a summary flags the regenerate', async () => {
    const sid = await newSession('regen');
    await addChunks(sid, ['a', 'b']);
    await insertCurrentSnapshot(sid, 2);

    const res = await plan({ job_type: 'session_summary', session_id: sid, mode: 'full' });
    expect(res.statusCode).toBe(200);
    const { plan: p } = JSON.parse(res.payload);
    expect(p.mode).toBe('full');
    expect(p.existing_summary).toBe(true);
    expect(p.input_chunks).toEqual({ offset: 0, count: 2, total: 2 });
  });

  it('incremental mode starts at the current snapshot boundary', async () => {
    const sid = await newSession('incr');
    await addChunks(sid, ['old 1', 'old 2', 'new 3', 'new 4', 'new 5']);
    await insertCurrentSnapshot(sid, 2);

    const res = await plan({ job_type: 'session_summary', session_id: sid, mode: 'incremental' });
    expect(res.statusCode).toBe(200);
    const { plan: p } = JSON.parse(res.payload);
    expect(p.mode).toBe('incremental');
    expect(p.existing_summary).toBe(true);
    expect(p.input_chunks).toEqual({ offset: 2, count: 3, total: 5 });
    expect(p.inputs.map((i: { type: string }) => i.type)).toContain('existing_summary');
  });

  it('incremental mode with nothing new returns the same 400 as the real create', async () => {
    const sid = await newSession('nothing-new');
    await addChunks(sid, ['a', 'b']);
    await insertCurrentSnapshot(sid, 2);
    const before = await countJobs();

    const res = await plan({ job_type: 'session_summary', session_id: sid, mode: 'incremental' });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.payload).error).toMatch(/No new session content/);
    // The sessions menu disables summary actions on this code.
    expect(JSON.parse(res.payload).code).toBe('no_new_content');
    expect(await countJobs()).toBe(before);
  });

  it('incremental mode without an existing summary returns 400', async () => {
    const sid = await newSession('no-summary');
    await addChunks(sid, ['a']);

    const res = await plan({ job_type: 'session_summary', session_id: sid, mode: 'incremental' });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.payload).error).toMatch(/No existing summary/);
    // Summary actions fall back to a full run only on this code.
    expect(JSON.parse(res.payload).code).toBe('no_existing_summary');
  });

  it('rejects a body with neither job_type nor definition_key', async () => {
    const res = await plan({ mode: 'full' });
    expect(res.statusCode).toBe(400);
  });
});
