import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { Client } from 'pg';
import { TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

// Same mock strategy as the schedules test: don't spawn a real CLI. The ledger
// captures the eagerly-created kdag.jobs / kdag.job_runs rows; executeJob is a
// fire-and-forget no-op.
vi.mock('../../src/services/kdag-executor', async () => {
  const actual = await vi.importActual<any>('../../src/services/kdag-executor');
  return {
    ...actual,
    executeJob: vi.fn(async (jobId: string) => `mock-completion-${jobId}`),
    hasPoolCapacity: () => true,
  };
});

import { processTriggers, debounceWindowStart } from '../../src/services/task-runner/triggers';
import * as jobRequest from '../../src/services/task-runner/job-request';

async function customDefinitionId(client: Client): Promise<string> {
  const def = await client.query<{ id: string }>(
    `SELECT id FROM kdag.job_definitions WHERE key = 'custom' LIMIT 1`
  );
  if (def.rowCount === 0) throw new Error("Seed definition 'custom' is missing in test DB");
  return def.rows[0].id;
}

async function insertTrigger(
  client: Client,
  opts: {
    conditionType?: string;
    conditionConfig?: Record<string, unknown>;
    debounceSeconds?: number;
    enabled?: boolean;
    request?: Record<string, unknown>;
  }
): Promise<string> {
  const defId = await customDefinitionId(client);
  const res = await client.query<{ id: string }>(
    `INSERT INTO kdag.triggers
       (name, condition_type, condition_config, debounce_seconds, job_definition_id, kdag_job_request, enabled)
     VALUES ($1, $2, $3::jsonb, $4, $5, $6::jsonb, $7)
     RETURNING id`,
    [
      `trig-test-${Date.now()}-${Math.random()}`,
      opts.conditionType ?? 'archived_snapshot_count_per_session',
      JSON.stringify(opts.conditionConfig ?? { scope: 'all', threshold_count: 2 }),
      opts.debounceSeconds ?? 600,
      defId,
      JSON.stringify(opts.request ?? { job_type: 'custom', prompt_text: 'from a test trigger' }),
      opts.enabled ?? true,
    ]
  );
  return res.rows[0].id;
}

/** Insert an active claude-code session with no snapshots. Returns the DB row id. */
async function insertBareSession(
  client: Client,
  opts: { nickname?: string } = {}
): Promise<string> {
  const a = await client.query<{ id: string }>("SELECT id FROM assistants WHERE handle = 'claude-code' LIMIT 1");
  const assistantId = a.rows[0].id;
  const fileUuid = crypto.randomUUID();
  const session = await client.query<{ id: string }>(
    `INSERT INTO sessions (session_id, assistant_id, project_dir, file_path, file_size, status, nickname)
     VALUES ($1, $2, '/tmp/test', $3, 100, 'active', $4)
     RETURNING id`,
    [fileUuid, assistantId, `/tmp/test/${fileUuid}.jsonl`, opts.nickname ?? null]
  );
  return session.rows[0].id;
}

/** Insert `count` live (non-trashed) session_summary_snapshots for a session.
 *  Each snapshot needs a real kdag.job_runs row (job_run_id is NOT NULL FK).
 *  Do NOT touch context_window_tokens_at_creation — that column is being dropped. */
async function insertSnapshots(client: Client, sessionId: string, count: number): Promise<void> {
  const a = await client.query<{ id: string }>("SELECT id FROM assistants WHERE handle = 'claude-code' LIMIT 1");
  const assistantId = a.rows[0].id;
  const jobType = await client.query<{ id: number }>("SELECT id FROM kdag.job_types WHERE key = 'session_summary'");
  for (let i = 0; i < count; i++) {
    const job = await client.query<{ id: string }>(
      `INSERT INTO kdag.jobs (job_type_id, assistant_id, requested_by) VALUES ($1, $2, 'test') RETURNING id`,
      [jobType.rows[0].id, assistantId]
    );
    const run = await client.query<{ id: string }>(
      `INSERT INTO kdag.job_runs (job_id, status) VALUES ($1, 'completed') RETURNING id`,
      [job.rows[0].id]
    );
    await client.query(
      `INSERT INTO session_summary_snapshots (session_id, job_run_id, content, chunk_count)
       VALUES ($1, $2, 'archival summary', 1)`,
      [sessionId, run.rows[0].id]
    );
  }
}

/** Convenience: a claude-code session with `snapshotCount` live snapshots. */
async function insertSessionWithSnapshots(
  client: Client,
  opts: { snapshotCount: number; nickname?: string }
): Promise<string> {
  const sessionId = await insertBareSession(client, { nickname: opts.nickname });
  await insertSnapshots(client, sessionId, opts.snapshotCount);
  return sessionId;
}

describe('task-runner: processTriggers', () => {
  let client: Client;

  beforeAll(async () => {
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
  });

  afterAll(async () => {
    await client.end();
  });

  beforeEach(async () => {
    await client.query(`DELETE FROM kdag.trigger_fires`);
    await client.query(`DELETE FROM kdag.triggers`);
    await client.query(`DELETE FROM session_summaries`);
    await client.query(`DELETE FROM session_summary_snapshots`);
    await client.query(`DELETE FROM session_compactions`);
    await client.query(`DELETE FROM session_chunks`);
    await client.query(`DELETE FROM sessions`);
    vi.clearAllMocks();
  });

  it('fires for a session over the snapshot threshold, ledger goes claimed → queued', async () => {
    // 3 live snapshots strictly exceeds threshold_count 2 → match. The override
    // forces a session_summary consolidate job. With consolidate prompt seeds
    // present it queues; in a migration-only test DB it fails at create. Either
    // way the claim-then-attempt path is exercised and a fire ledger row is
    // written with the override's session_id.
    const sessionId = await insertSessionWithSnapshots(client, { snapshotCount: 3 });
    const triggerId = await insertTrigger(client, {
      conditionType: 'archived_snapshot_count_per_session',
      conditionConfig: { scope: 'all', threshold_count: 2 },
    });

    const result = await processTriggers();

    expect(result.triggersExamined).toBe(1);
    expect(result.matchesFound).toBe(1);
    expect(result.firesClaimed).toBe(1);

    const fires = await client.query<{ status: string; job_id: string | null; error: string | null }>(
      `SELECT status, job_id, run_id, error FROM kdag.trigger_fires WHERE trigger_id = $1`,
      [triggerId]
    );
    expect(fires.rowCount).toBe(1);
    expect(['queued', 'failed_to_create']).toContain(fires.rows[0].status);
    if (fires.rows[0].status === 'queued') {
      expect(fires.rows[0].job_id).toBeTruthy();
    }
    expect(sessionId).toBeTruthy();
  });

  it('does not fire when the live snapshot count is at or below threshold', async () => {
    // 1 live snapshot, threshold_count 5 → no match (needs strictly > 5).
    await insertSessionWithSnapshots(client, { snapshotCount: 1 });
    await insertTrigger(client, { conditionConfig: { scope: 'all', threshold_count: 5 } });

    const result = await processTriggers();
    expect(result.matchesFound).toBe(0);
    expect(result.firesClaimed).toBe(0);
  });

  it('debounces: two ticks in the same window produce only one fire', async () => {
    await insertSessionWithSnapshots(client, { snapshotCount: 3 });
    const triggerId = await insertTrigger(client, {
      conditionConfig: { scope: 'all', threshold_count: 2 },
      debounceSeconds: 3600,
    });

    const first = await processTriggers();
    const second = await processTriggers();

    expect(first.firesClaimed).toBe(1);
    expect(second.firesClaimed).toBe(0);
    expect(second.firesSkipped).toBe(1);

    const fires = await client.query(`SELECT COUNT(*)::int AS c FROM kdag.trigger_fires WHERE trigger_id = $1`, [triggerId]);
    expect(fires.rows[0].c).toBe(1);
  });

  it('marks a trigger unhealthy on unknown condition_type without touching enabled (plan 019ea8cb)', async () => {
    // The old behavior (UPDATE enabled = false on unknown condition_type)
    // was changed to preserve user intent. enabled is now worker-readonly;
    // the worker only flips is_healthy + records last_eval_error so the
    // trigger can self-heal on the next tick once the cause clears.
    const triggerId = await insertTrigger(client, { conditionType: 'no_such_condition' });

    const result = await processTriggers();
    expect(result.firesClaimed).toBe(0);

    const row = await client.query(
      `SELECT enabled, is_healthy, last_eval_error, last_eval_error_at, consecutive_eval_errors
         FROM kdag.triggers WHERE id = $1`,
      [triggerId]
    );
    // Critical: enabled stays true. User intent is not silently erased.
    expect(row.rows[0].enabled).toBe(true);
    expect(row.rows[0].is_healthy).toBe(false);
    expect(row.rows[0].last_eval_error).toMatch(/Unknown condition_type/);
    expect(row.rows[0].last_eval_error_at).not.toBeNull();
    expect(row.rows[0].consecutive_eval_errors).toBe(1);
  });

  it('auto-recovers an unhealthy trigger on the next successful evaluate (plan 019ea8cb)', async () => {
    // A trigger that was previously marked unhealthy must self-heal on the
    // first successful evaluator run — no manual toggle, no separate retry
    // mechanism. The worker just keeps evaluating every enabled trigger
    // every tick.
    await insertSessionWithSnapshots(client, { snapshotCount: 3 });
    const triggerId = await insertTrigger(client, {
      conditionConfig: { scope: 'all', threshold_count: 2 },
    });

    // Plant an unhealthy state as if a prior tick had hit an error.
    await client.query(
      `UPDATE kdag.triggers
          SET is_healthy = false,
              last_eval_error = '08006: connection timeout',
              last_eval_error_at = NOW() - INTERVAL '1 hour',
              consecutive_eval_errors = 3
        WHERE id = $1`,
      [triggerId]
    );

    // Tick. The evaluator should succeed; the success path clears the
    // health fields.
    await processTriggers();

    const row = await client.query(
      `SELECT enabled, is_healthy, last_eval_error, last_eval_error_at, consecutive_eval_errors
         FROM kdag.triggers WHERE id = $1`,
      [triggerId]
    );
    expect(row.rows[0].enabled).toBe(true);
    expect(row.rows[0].is_healthy).toBe(true);
    expect(row.rows[0].last_eval_error).toBeNull();
    expect(row.rows[0].last_eval_error_at).toBeNull();
    expect(row.rows[0].consecutive_eval_errors).toBe(0);
  });

  it('skips the health UPDATE on the happy path (idempotent recovery)', async () => {
    // The success path's markTriggerHealthy is gated on
    // !is_healthy || consecutive_eval_errors !== 0 so most ticks don't
    // bump updated_at. Verify by capturing updated_at before/after.
    await insertSessionWithSnapshots(client, { snapshotCount: 3 });
    const triggerId = await insertTrigger(client, {
      conditionConfig: { scope: 'all', threshold_count: 2 },
    });

    const before = await client.query(
      `SELECT updated_at FROM kdag.triggers WHERE id = $1`,
      [triggerId]
    );

    await processTriggers();

    const after = await client.query(
      `SELECT updated_at FROM kdag.triggers WHERE id = $1`,
      [triggerId]
    );
    expect(after.rows[0].updated_at).toEqual(before.rows[0].updated_at);
  });

  it('skips disabled triggers entirely', async () => {
    await insertSessionWithSnapshots(client, { snapshotCount: 3 });
    await insertTrigger(client, {
      conditionConfig: { scope: 'all', threshold_count: 2 },
      enabled: false,
    });

    const result = await processTriggers();
    expect(result.triggersExamined).toBe(0);
    expect(result.firesClaimed).toBe(0);
  });

  it('debounceWindowStart floors to the debounce boundary', () => {
    const now = new Date('2026-05-22T12:34:56.000Z');
    const w = debounceWindowStart(now, 3600); // hourly buckets
    expect(w.toISOString()).toBe('2026-05-22T12:00:00.000Z');
  });
});

describe('task-runner: triggers preserve orphaned job_id on failed_to_run', () => {
  let client: Client;

  beforeAll(async () => {
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
  });
  afterAll(async () => { await client.end(); });
  beforeEach(async () => {
    await client.query(`DELETE FROM kdag.trigger_fires`);
    await client.query(`DELETE FROM kdag.triggers`);
    await client.query(`DELETE FROM session_summaries`);
    await client.query(`DELETE FROM session_summary_snapshots`);
    await client.query(`DELETE FROM session_compactions`);
    await client.query(`DELETE FROM session_chunks`);
    await client.query(`DELETE FROM sessions`);
    vi.clearAllMocks();
  });

  it('records failed_to_run with job_id when createAndRunKdagJobFromRequest throws 429 carrying err.extra.jobId', async () => {
    await insertSessionWithSnapshots(client, { snapshotCount: 3 });
    const triggerId = await insertTrigger(client, {
      conditionType: 'archived_snapshot_count_per_session',
      conditionConfig: { scope: 'all', threshold_count: 2 },
      debounceSeconds: 60,
      request: { job_type: 'custom', prompt_text: 'from failed-to-run test' },
    });

    // The orphan job_id must reference a real kdag.jobs row (FK on
    // trigger_fires.job_id). Create one to stand in for the would-be orphan.
    const assistant = await client.query<{ id: string }>("SELECT id FROM assistants WHERE handle = 'claude-code' LIMIT 1");
    const jobType = await client.query<{ id: number }>("SELECT id FROM kdag.job_types WHERE key = 'custom'");
    const orphan = await client.query<{ id: string }>(
      `INSERT INTO kdag.jobs (job_type_id, assistant_id, requested_by) VALUES ($1, $2, 'test-orphan') RETURNING id`,
      [jobType.rows[0].id, assistant.rows[0].id]
    );
    const ORPHAN_JOB_ID = orphan.rows[0].id;

    const spy = vi.spyOn(jobRequest, 'createAndRunKdagJobFromRequest').mockRejectedValueOnce(
      new jobRequest.KdagJobRequestError(429, 'Queue is full (max 20)', { jobId: ORPHAN_JOB_ID })
    );

    const result = await processTriggers();
    spy.mockRestore();

    expect(result.firesFailedToRun).toBe(1);
    const fires = await client.query<{ status: string; error: string; job_id: string | null }>(
      `SELECT status, error, job_id FROM kdag.trigger_fires WHERE trigger_id = $1`,
      [triggerId]
    );
    expect(fires.rows[0].status).toBe('failed_to_run');
    expect(fires.rows[0].error).toContain('Queue is full');
    expect(fires.rows[0].job_id).toBe(ORPHAN_JOB_ID);
  });
});

describe('task-runner: /stuck-claims route unions schedule_fires + trigger_fires', () => {
  let client: Client;
  let app: any;

  beforeAll(async () => {
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    // Set up a Fastify instance with just the task-runner route mounted.
    const Fastify = (await import('fastify')).default;
    const taskRunnerRoutes = (await import('../../src/routes/task-runner')).default;
    app = Fastify();
    await app.register(taskRunnerRoutes, { prefix: '/api/task-runner' });
    await app.ready();
  });
  afterAll(async () => { await app.close(); await client.end(); });
  beforeEach(async () => {
    await client.query(`DELETE FROM kdag.trigger_fires`);
    await client.query(`DELETE FROM kdag.schedule_fires`);
    await client.query(`DELETE FROM kdag.triggers`);
    await client.query(`DELETE FROM kdag.schedules`);
  });

  it('returns stuck claims from BOTH schedule_fires and trigger_fires', async () => {
    const def = await client.query<{ id: string }>(`SELECT id FROM kdag.job_definitions WHERE key = 'custom' LIMIT 1`);
    const sched = await client.query<{ id: string }>(
      `INSERT INTO kdag.schedules (name, cron_expression, timezone, job_definition_id, kdag_job_request, next_run_at, misfire_policy)
       VALUES ('stuck-schedule', '*/15 * * * *', 'UTC', $1, '{"job_type":"custom","prompt_text":"x"}'::jsonb, NOW(), 'fire_once') RETURNING id`,
      [def.rows[0].id]
    );
    const trig = await client.query<{ id: string }>(
      `INSERT INTO kdag.triggers (name, condition_type, condition_config, debounce_seconds, job_definition_id, kdag_job_request)
       VALUES ('stuck-trigger', 'archived_snapshot_count_per_session', '{"scope":"all","threshold_count":2}'::jsonb, 60, $1, '{"job_type":"custom","prompt_text":"x"}'::jsonb) RETURNING id`,
      [def.rows[0].id]
    );
    // Both rows are old enough to be 'stuck' (claimed > 3x default interval ago).
    await client.query(
      `INSERT INTO kdag.schedule_fires (schedule_id, occurrence_at, status, claimed_at)
       VALUES ($1, NOW() - INTERVAL '10 minutes', 'claimed', NOW() - INTERVAL '10 minutes')`,
      [sched.rows[0].id]
    );
    await client.query(
      `INSERT INTO kdag.trigger_fires (trigger_id, dedupe_key, debounce_window_start, status, claimed_at)
       VALUES ($1, 'session:abc', NOW() - INTERVAL '10 minutes', 'claimed', NOW() - INTERVAL '10 minutes')`,
      [trig.rows[0].id]
    );

    const res = await app.inject({ method: 'GET', url: '/api/task-runner/stuck-claims' });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    const sources = body.stuck_claims.map((c: any) => c.source_table).sort();
    expect(sources).toEqual(['schedule_fires', 'trigger_fires']);
  });
});

/**
 * Plan 019ea8cb: PATCH /triggers/:id clears worker-recorded health state
 * when (and only when) the user touches the predicate. Editing the broken
 * thing is the explicit "give the new config a fresh shot" signal — the
 * next tick's evaluator gets a clean slate to either succeed (clears health
 * naturally via markTriggerHealthy) or fail again (re-records the error).
 * Editing unrelated fields (name, debounce, enabled toggle, notify) must
 * NOT touch health — those changes don't fix the broken predicate.
 */
describe('task-runner: PATCH /triggers/:id clears health on condition edits (plan 019ea8cb)', () => {
  let client: Client;
  let app: any;

  beforeAll(async () => {
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    const Fastify = (await import('fastify')).default;
    const taskRunnerRoutes = (await import('../../src/routes/task-runner')).default;
    app = Fastify();
    await app.register(taskRunnerRoutes, { prefix: '/api/task-runner' });
    await app.ready();
  });
  afterAll(async () => { await app.close(); await client.end(); });
  beforeEach(async () => {
    await client.query(`DELETE FROM kdag.trigger_fires`);
    await client.query(`DELETE FROM kdag.triggers`);
  });

  /**
   * Plant an unhealthy state directly on a freshly-inserted trigger so the
   * PATCH route is the only thing that can clear it during the test.
   */
  async function unhealthyTrigger(): Promise<string> {
    const id = await insertTrigger(client, {
      conditionConfig: { scope: 'all', threshold_count: 2 },
    });
    await client.query(
      `UPDATE kdag.triggers
          SET is_healthy = false,
              last_eval_error = '42P01: column "stale_column" does not exist',
              last_eval_error_at = NOW() - INTERVAL '1 hour',
              consecutive_eval_errors = 3
        WHERE id = $1`,
      [id]
    );
    return id;
  }

  it('clears health when condition_config changes', async () => {
    const id = await unhealthyTrigger();

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/task-runner/triggers/${id}`,
      payload: { condition_config: { scope: 'all', threshold_count: 10 } },
    });
    expect(res.statusCode).toBe(200);

    const row = await client.query(
      `SELECT is_healthy, last_eval_error, last_eval_error_at, consecutive_eval_errors
         FROM kdag.triggers WHERE id = $1`,
      [id]
    );
    expect(row.rows[0].is_healthy).toBe(true);
    expect(row.rows[0].last_eval_error).toBeNull();
    expect(row.rows[0].last_eval_error_at).toBeNull();
    expect(row.rows[0].consecutive_eval_errors).toBe(0);
  });

  it('clears health when condition_type changes', async () => {
    const id = await unhealthyTrigger();

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/task-runner/triggers/${id}`,
      payload: {
        condition_type: 'archived_snapshot_count_per_session',
        // Provide a config valid for the new type so the route's
        // post-patch validateConfig pass doesn't 400 us.
        condition_config: { scope: 'all', threshold_count: 2 },
      },
    });
    expect(res.statusCode).toBe(200);

    const row = await client.query(
      `SELECT is_healthy, last_eval_error, consecutive_eval_errors FROM kdag.triggers WHERE id = $1`,
      [id]
    );
    expect(row.rows[0].is_healthy).toBe(true);
    expect(row.rows[0].last_eval_error).toBeNull();
    expect(row.rows[0].consecutive_eval_errors).toBe(0);
  });

  it('does NOT clear health when only unrelated fields change (name, debounce, enabled, notify)', async () => {
    const id = await unhealthyTrigger();

    // Fire four PATCHes that touch only fields the plan calls out as
    // health-unrelated: name, debounce_seconds, enabled, notify_on_completion.
    // None of them fix the broken predicate, so health must persist.
    const patches: Record<string, unknown>[] = [
      { name: 'renamed-trigger' },
      { debounce_seconds: 1200 },
      { enabled: false },
      { notify_on_completion: false },
    ];
    for (const payload of patches) {
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/task-runner/triggers/${id}`,
        payload,
      });
      expect(res.statusCode).toBe(200);
    }

    const row = await client.query(
      `SELECT is_healthy, last_eval_error, consecutive_eval_errors FROM kdag.triggers WHERE id = $1`,
      [id]
    );
    // Health state must still carry the planted values.
    expect(row.rows[0].is_healthy).toBe(false);
    expect(row.rows[0].last_eval_error).toMatch(/stale_column/);
    expect(row.rows[0].consecutive_eval_errors).toBe(3);
  });

  it('exposes the four health fields on the trigger response payload', async () => {
    const id = await unhealthyTrigger();

    // The list endpoint and the PATCH/GET single-trigger endpoints share
    // formatTrigger, so checking the PATCH response is sufficient to lock
    // the wire shape. PATCH with an empty body returns the existing row
    // unchanged via the no-op short-circuit.
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/task-runner/triggers/${id}`,
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.trigger).toMatchObject({
      is_healthy: false,
      last_eval_error: expect.stringMatching(/stale_column/),
      consecutive_eval_errors: 3,
    });
    // last_eval_error_at is an ISO string when set; null otherwise.
    expect(typeof body.trigger.last_eval_error_at).toBe('string');
  });
});

/**
 * POST /api/task-runner/triggers/:id/evaluate names the matched sessions.
 * The dry-run previously returned only match_count; now each match carries a
 * `label` (the session nickname, or a short id fallback) so the user can see
 * WHICH sessions would fire, not just how many.
 */
describe('POST /api/task-runner/triggers/:id/evaluate — match labels', () => {
  let client: Client;
  let app: any;

  beforeAll(async () => {
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    const Fastify = (await import('fastify')).default;
    const taskRunnerRoutes = (await import('../../src/routes/task-runner')).default;
    app = Fastify();
    await app.register(taskRunnerRoutes, { prefix: '/api/task-runner' });
    await app.ready();
  });
  afterAll(async () => { await app.close(); await client.end(); });
  beforeEach(async () => {
    await client.query(`DELETE FROM kdag.trigger_fires`);
    await client.query(`DELETE FROM kdag.triggers`);
    await client.query(`DELETE FROM session_summaries`);
    await client.query(`DELETE FROM session_summary_snapshots`);
    await client.query(`DELETE FROM session_compactions`);
    await client.query(`DELETE FROM session_chunks`);
    await client.query(`DELETE FROM sessions`);
  });

  it('labels a matched session with its nickname', async () => {
    // 3 live snapshots > threshold_count 2 → matches. Give it a nickname so the
    // dry-run can name it.
    const sessionId = await insertSessionWithSnapshots(client, { snapshotCount: 3, nickname: 'fixtsess' });
    const triggerId = await insertTrigger(client, {
      conditionConfig: { scope: 'all', threshold_count: 2 },
    });

    const res = await app.inject({
      method: 'POST',
      url: `/api/task-runner/triggers/${triggerId}/evaluate`,
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.match_count).toBe(1);
    expect(body.matches).toHaveLength(1);
    expect(body.matches[0].dedupe_key).toBe(`session:${sessionId}`);
    expect(body.matches[0].label).toBe('fixtsess');
  });

  it('falls back to a short session id label when the session has no nickname', async () => {
    await insertSessionWithSnapshots(client, { snapshotCount: 3 });
    // No nickname set.
    const triggerId = await insertTrigger(client, {
      conditionConfig: { scope: 'all', threshold_count: 2 },
    });

    const res = await app.inject({
      method: 'POST',
      url: `/api/task-runner/triggers/${triggerId}/evaluate`,
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.match_count).toBe(1);
    // Fallback shape: "session <first 8 of the file UUID>".
    expect(body.matches[0].label).toMatch(/^session [0-9a-f]{8}$/);
  });

  it('returns an empty matches array when nothing matches', async () => {
    // 1 live snapshot, threshold_count 5 → no match.
    await insertSessionWithSnapshots(client, { snapshotCount: 1 });
    const triggerId = await insertTrigger(client, {
      conditionConfig: { scope: 'all', threshold_count: 5 },
    });

    const res = await app.inject({
      method: 'POST',
      url: `/api/task-runner/triggers/${triggerId}/evaluate`,
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.match_count).toBe(0);
    expect(body.matches).toEqual([]);
  });
});
