import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { Client } from 'pg';
import Fastify from 'fastify';
import { TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

// Mock executeJob so the runner does NOT actually try to spawn a CLI in the
// test env. createAndRunKdagJobFromRequest creates the kdag.jobs row and the
// kdag.job_runs row eagerly itself, then calls executeJob fire-and-forget —
// the run row is what the ledger captures, so a no-op executeJob is fine.
vi.mock('../../src/services/kdag-executor', async () => {
  const actual = await vi.importActual<any>('../../src/services/kdag-executor');
  return {
    ...actual,
    executeJob: vi.fn(async (jobId: string) => `mock-completion-${jobId}`),
    hasPoolCapacity: () => true,
  };
});

import { processSchedules } from '../../src/services/task-runner/schedules';
import { sweepStuckClaims } from '../../src/services/task-runner/sweep';
import * as jobRequest from '../../src/services/task-runner/job-request';
import taskRunnerRoutes from '../../src/routes/task-runner';

const SCHEDULE_NAME_PREFIX = 'tr-test-';

async function insertSchedule(
  client: Client,
  opts: {
    name?: string;
    cron?: string;
    nextRunAt: Date;
    misfire?: 'skip' | 'fire_once' | 'catch_up';
    catchUpMax?: number;
    enabled?: boolean;
    createdAt?: Date;
  }
): Promise<string> {
  // Use the seeded 'custom' definition (single-prompt) which is created by db:seed.
  const def = await client.query<{ id: string }>(
    `SELECT id FROM kdag.job_definitions WHERE key = 'custom' LIMIT 1`
  );
  if (def.rowCount === 0) throw new Error("Seed definition 'custom' is missing in test DB");

  const result = await client.query<{ id: string }>(
    `INSERT INTO kdag.schedules
       (name, cron_expression, timezone, job_definition_id, kdag_job_request, next_run_at,
        misfire_policy, catch_up_max, enabled, created_at)
     VALUES ($1, $2, 'UTC', $3, $4::jsonb, $5, $6, $7, $8, COALESCE($9, NOW()))
     RETURNING id`,
    [
      opts.name ?? `${SCHEDULE_NAME_PREFIX}${Date.now()}-${Math.random()}`,
      opts.cron ?? '*/15 * * * *',
      def.rows[0].id,
      JSON.stringify({ job_type: 'custom', prompt_text: 'hello from a test schedule' }),
      opts.nextRunAt,
      opts.misfire ?? 'fire_once',
      opts.catchUpMax ?? 50,
      opts.enabled ?? true,
      opts.createdAt ?? null,
    ]
  );
  return result.rows[0].id;
}

describe('task-runner: processSchedules + sweepStuckClaims', () => {
  let client: Client;

  beforeAll(async () => {
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
  });

  afterAll(async () => {
    await client.end();
  });

  beforeEach(async () => {
    await client.query(`DELETE FROM kdag.schedule_fires`);
    await client.query(`DELETE FROM kdag.schedules`);
    // Don't truncate kdag.jobs / job_runs — created fresh in each test and
    // cleaned up by the next setup() drop on suite re-run.
    vi.clearAllMocks();
  });

  it('fires the ping job on enable and starts a new 55-minute cadence once', async () => {
    await client.query(
      `INSERT INTO kdag.job_definitions (key, name, description, is_system)
       VALUES ('ping-active-sessions', 'Ping Active Sessions', 'Test stub', false)
       ON CONFLICT (key) DO NOTHING`
    );
    const def = await client.query<{ id: string }>(
      `SELECT id FROM kdag.job_definitions WHERE key = 'ping-active-sessions'`
    );
    expect(def.rows).toHaveLength(1);
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO kdag.schedules
         (name, enabled, cron_expression, timezone, job_definition_id,
          kdag_job_request, next_run_at, misfire_policy)
       VALUES ($1, false, '@every 55m', 'UTC', $2, $3::jsonb, $4, 'skip')
       RETURNING id`,
      [
        `${SCHEDULE_NAME_PREFIX}ping-enable`,
        def.rows[0].id,
        JSON.stringify({ definition_key: 'ping-active-sessions' }),
        new Date(Date.now() + 20 * 60_000),
      ]
    );
    const scheduleId = inserted.rows[0].id;
    const app = Fastify();
    await app.register(taskRunnerRoutes, { prefix: '/api/task-runner' });
    try {
      const enabledAt = Date.now();
      const response = await app.inject({
        method: 'PATCH', url: `/api/task-runner/schedules/${scheduleId}`, payload: { enabled: true },
      });
      expect(response.statusCode).toBe(200);
      const row = await client.query<{ next_run_at: Date }>(
        `SELECT next_run_at FROM kdag.schedules WHERE id = $1`, [scheduleId]
      );
      expect(response.json().schedule.next_run_at).toBe(row.rows[0].next_run_at.toISOString());
      expect(row.rows[0].next_run_at.getTime()).toBeGreaterThanOrEqual(enabledAt + 55 * 60_000);
      expect(row.rows[0].next_run_at.getTime()).toBeLessThanOrEqual(Date.now() + 55 * 60_000);
      const fires = await client.query<{ status: string; job_id: string; error: string | null }>(
        `SELECT status, job_id, error FROM kdag.schedule_fires WHERE schedule_id = $1`, [scheduleId]
      );
      expect(fires.rows).toHaveLength(1);
      expect(fires.rows[0].error).toBeNull();
      expect(fires.rows[0].status).toBe('queued');
      expect(fires.rows[0].job_id).toBeTruthy();

      const repeated = await app.inject({
        method: 'PATCH', url: `/api/task-runner/schedules/${scheduleId}`, payload: { enabled: true },
      });
      expect(repeated.statusCode).toBe(200);
      const afterRepeat = await client.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM kdag.schedule_fires WHERE schedule_id = $1`, [scheduleId]
      );
      expect(afterRepeat.rows[0].count).toBe('1');
    } finally {
      await app.close();
    }
  });

  it('does not immediately fire an unrelated schedule when enabled', async () => {
    const originalNext = new Date(Date.now() + 20 * 60_000);
    const scheduleId = await insertSchedule(client, { nextRunAt: originalNext, enabled: false });
    const app = Fastify();
    await app.register(taskRunnerRoutes, { prefix: '/api/task-runner' });
    try {
      const response = await app.inject({
        method: 'PATCH', url: `/api/task-runner/schedules/${scheduleId}`, payload: { enabled: true },
      });
      expect(response.statusCode).toBe(200);
      const row = await client.query<{ next_run_at: Date }>(
        `SELECT next_run_at FROM kdag.schedules WHERE id = $1`, [scheduleId]
      );
      expect(row.rows[0].next_run_at.toISOString()).toBe(originalNext.toISOString());
      const fires = await client.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM kdag.schedule_fires WHERE schedule_id = $1`, [scheduleId]
      );
      expect(fires.rows[0].count).toBe('0');
    } finally {
      await app.close();
    }
  });

  it('fires a due schedule, creates a kdag job + run, ledger goes claimed → queued', async () => {
    const past = new Date(Date.now() - 60_000);
    const scheduleId = await insertSchedule(client, { nextRunAt: past, misfire: 'fire_once' });

    const result = await processSchedules();

    expect(result.schedulesExamined).toBe(1);
    expect(result.occurrencesClaimed).toBe(1);
    expect(result.firesQueued).toBe(1);
    expect(result.firesFailedToCreate).toBe(0);

    const fires = await client.query(
      `SELECT * FROM kdag.schedule_fires WHERE schedule_id = $1`,
      [scheduleId]
    );
    expect(fires.rowCount).toBe(1);
    expect(fires.rows[0].status).toBe('queued');
    expect(fires.rows[0].job_id).toBeTruthy();
    expect(fires.rows[0].run_id).toBeTruthy();
    expect(fires.rows[0].resolved_at).toBeTruthy();
    expect(fires.rows[0].occurrence_at.toISOString()).toBe(past.toISOString());

    // kdag job + run actually landed
    const jobs = await client.query(`SELECT * FROM kdag.jobs WHERE id = $1`, [fires.rows[0].job_id]);
    expect(jobs.rowCount).toBe(1);
    const runs = await client.query(`SELECT * FROM kdag.job_runs WHERE id = $1`, [fires.rows[0].run_id]);
    expect(runs.rowCount).toBe(1);
    // next_run_at advanced past now
    const sched = await client.query(`SELECT next_run_at FROM kdag.schedules WHERE id = $1`, [scheduleId]);
    expect(sched.rows[0].next_run_at.getTime()).toBeGreaterThan(Date.now());
  });

  it('double-tick on the same occurrence only fires once (UNIQUE collision)', async () => {
    const past = new Date(Date.now() - 60_000);
    const scheduleId = await insertSchedule(client, { nextRunAt: past, misfire: 'fire_once' });

    // First tick fires, advances next_run_at into the future.
    const r1 = await processSchedules();
    expect(r1.occurrencesClaimed).toBe(1);

    // Re-rewind next_run_at to simulate a concurrent tick that read the old
    // value and tries to claim the same occurrence_at.
    await client.query(`UPDATE kdag.schedules SET next_run_at = $1 WHERE id = $2`, [past, scheduleId]);
    const r2 = await processSchedules();
    expect(r2.occurrencesAttempted).toBe(1);
    expect(r2.occurrencesClaimed).toBe(0);
    expect(r2.occurrencesSkipped).toBe(1);
    expect(r2.firesQueued).toBe(0);

    const fires = await client.query(`SELECT COUNT(*)::int AS c FROM kdag.schedule_fires WHERE schedule_id = $1`, [scheduleId]);
    expect(fires.rows[0].c).toBe(1);
  });

  it('fire_once collapses many missed occurrences into ONE fire keyed on next_run_at (not NOW)', async () => {
    // next_run_at set 2 hours ago — a */15 cron would have 8 missed occurrences.
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const scheduleId = await insertSchedule(client, { nextRunAt: twoHoursAgo, misfire: 'fire_once' });

    const result = await processSchedules();
    expect(result.occurrencesClaimed).toBe(1);
    expect(result.firesQueued).toBe(1);

    const fires = await client.query(`SELECT occurrence_at FROM kdag.schedule_fires WHERE schedule_id = $1`, [scheduleId]);
    expect(fires.rowCount).toBe(1);
    // The occurrence_at must equal the persisted next_run_at, NOT wall-clock NOW.
    expect(fires.rows[0].occurrence_at.toISOString()).toBe(twoHoursAgo.toISOString());
  });

  it("skip policy drops fires that are more than one interval overdue", async () => {
    // */15 cron, next_run_at one hour ago — way past one 15-min interval.
    const longAgo = new Date(Date.now() - 60 * 60 * 1000);
    await insertSchedule(client, { nextRunAt: longAgo, misfire: 'skip' });

    const result = await processSchedules();
    expect(result.schedulesExamined).toBe(1);
    expect(result.occurrencesAttempted).toBe(0);
    expect(result.firesQueued).toBe(0);

    const fires = await client.query(`SELECT COUNT(*)::int AS c FROM kdag.schedule_fires`);
    expect(fires.rows[0].c).toBe(0);
  });

  it('catch_up enumerates every missed occurrence between anchor and now, capped at catch_up_max', async () => {
    // 2-hour gap, */15 cron — 8 missed occurrences. Cap at 3 so we drop 5.
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const scheduleId = await insertSchedule(client, {
      nextRunAt: new Date(twoHoursAgo.getTime() + 15 * 60 * 1000),
      createdAt: twoHoursAgo,
      misfire: 'catch_up',
      catchUpMax: 3,
    });

    const result = await processSchedules();
    expect(result.occurrencesClaimed).toBe(3);
    expect(result.firesQueued).toBe(3);

    const fires = await client.query(
      `SELECT COUNT(*)::int AS c FROM kdag.schedule_fires WHERE schedule_id = $1`,
      [scheduleId]
    );
    expect(fires.rows[0].c).toBe(3);
  });

  it("next_run_at advances even when fire fails to create", async () => {
    const past = new Date(Date.now() - 60_000);
    const scheduleId = await insertSchedule(client, { nextRunAt: past, misfire: 'fire_once' });

    // Replace createAndRunKdagJobFromRequest to throw a non-409/429 error so
    // the ledger records 'failed_to_create'.
    const spy = vi.spyOn(jobRequest, 'createAndRunKdagJobFromRequest').mockRejectedValueOnce(
      new jobRequest.KdagJobRequestError(500, 'simulated create failure')
    );

    const result = await processSchedules();
    spy.mockRestore();

    expect(result.firesFailedToCreate).toBe(1);
    expect(result.firesQueued).toBe(0);

    const fires = await client.query(`SELECT status, error FROM kdag.schedule_fires WHERE schedule_id = $1`, [scheduleId]);
    expect(fires.rows[0].status).toBe('failed_to_create');
    expect(fires.rows[0].error).toContain('simulated create failure');

    // next_run_at advanced regardless of the failure.
    const sched = await client.query(`SELECT next_run_at FROM kdag.schedules WHERE id = $1`, [scheduleId]);
    expect(sched.rows[0].next_run_at.getTime()).toBeGreaterThan(Date.now());
  });

  it('records failed_to_run with job_id when the create succeeds but the run-start path fails', async () => {
    const past = new Date(Date.now() - 60_000);
    const scheduleId = await insertSchedule(client, { nextRunAt: past, misfire: 'fire_once' });

    // 409 / 429 status codes are the contract for "job was created, the run
    // failed afterwards". The schedules worker maps these to failed_to_run and
    // MUST preserve the orphaned job_id carried in err.extra. The id must
    // reference a real kdag.jobs row (FK on schedule_fires.job_id) — create
    // one to stand in for the would-be orphan.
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

    const result = await processSchedules();
    spy.mockRestore();

    expect(result.firesFailedToRun).toBe(1);

    const fires = await client.query<{ status: string; error: string; job_id: string | null }>(
      `SELECT status, error, job_id FROM kdag.schedule_fires WHERE schedule_id = $1`,
      [scheduleId]
    );
    expect(fires.rows[0].status).toBe('failed_to_run');
    expect(fires.rows[0].error).toContain('Queue is full');
    expect(fires.rows[0].job_id).toBe(ORPHAN_JOB_ID);
  });

  it('sweepStuckClaims marks claim rows older than 3x interval as abandoned', async () => {
    const past = new Date(Date.now() - 60_000);
    const scheduleId = await insertSchedule(client, { nextRunAt: past });
    // Hand-insert a claim row simulating a process crash mid-fire — old
    // claimed_at, status still 'claimed'.
    const fireResult = await client.query<{ id: string }>(
      `INSERT INTO kdag.schedule_fires (schedule_id, occurrence_at, status, claimed_at)
       VALUES ($1, $2, 'claimed', NOW() - INTERVAL '10 minutes')
       RETURNING id`,
      [scheduleId, past]
    );
    const fireId = fireResult.rows[0].id;

    // Threshold is 3x interval. We pass 1000ms so threshold = 3s. The 10-min
    // old claim is well past that and should be marked abandoned.
    const result = await sweepStuckClaims(1000);
    expect(result.scheduleFiresAbandoned).toBe(1);

    const fire = await client.query(`SELECT status, error, resolved_at FROM kdag.schedule_fires WHERE id = $1`, [fireId]);
    expect(fire.rows[0].status).toBe('abandoned');
    expect(fire.rows[0].error).toMatch(/claim never resolved/);
    expect(fire.rows[0].resolved_at).toBeTruthy();
  });

  it('does NOT abandon claims that are still within the threshold window', async () => {
    const past = new Date(Date.now() - 60_000);
    const scheduleId = await insertSchedule(client, { nextRunAt: past });
    // Fresh claim row — claimed_at = NOW.
    await client.query(
      `INSERT INTO kdag.schedule_fires (schedule_id, occurrence_at, status)
       VALUES ($1, $2, 'claimed')`,
      [scheduleId, past]
    );

    // Sweep with a generous threshold — should NOT touch the fresh claim.
    const result = await sweepStuckClaims(30_000);
    expect(result.scheduleFiresAbandoned).toBe(0);

    const fire = await client.query(`SELECT status FROM kdag.schedule_fires WHERE schedule_id = $1`, [scheduleId]);
    expect(fire.rows[0].status).toBe('claimed');
  });
});
