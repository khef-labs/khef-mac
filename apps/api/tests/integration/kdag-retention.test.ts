import { beforeAll, afterAll, afterEach, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;
import { cleanupJobHistory, JOB_RETENTION_MS } from '../../src/services/task-runner/retention';

describe('Kdag 24-hour history retention', () => {
  let client: Client;
  let assistantId: string;
  let jobTypeId: number;
  let definitionId: string;
  const jobs: string[] = [];
  const schedules: string[] = [];
  const triggers: string[] = [];
  const sessions: string[] = [];
  const now = new Date('2030-01-03T12:00:00Z');
  const old = new Date(now.getTime() - JOB_RETENTION_MS - 1);
  const boundary = new Date(now.getTime() - JOB_RETENTION_MS);

  async function job(status = 'completed', completed: Date | null = old) {
    const j = await client.query(`INSERT INTO kdag.jobs (job_type_id, assistant_id, created_at)
      VALUES ($1, $2, $3) RETURNING id`, [jobTypeId, assistantId, old]);
    const id = j.rows[0].id;
    jobs.push(id);
    const r = await client.query(`INSERT INTO kdag.job_runs (job_id, status, completed_at)
      VALUES ($1, $2, $3) RETURNING id`, [id, status, completed]);
    return { id, runId: r.rows[0].id as string };
  }

  async function exists(id: string) {
    return (await client.query('SELECT 1 FROM kdag.jobs WHERE id = $1', [id])).rowCount !== 0;
  }

  beforeAll(async () => {
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    assistantId = (await client.query("SELECT id FROM assistants WHERE handle = 'claude-code'")).rows[0].id;
    jobTypeId = (await client.query("SELECT id FROM kdag.job_types WHERE key = 'session_summary'")).rows[0].id;
    definitionId = (await client.query("SELECT id FROM kdag.job_definitions WHERE key = 'custom'")).rows[0].id;
  });
  afterEach(async () => {
    await client.query('DELETE FROM kdag.schedules WHERE id = ANY($1::uuid[])', [schedules.splice(0)]);
    await client.query('DELETE FROM kdag.triggers WHERE id = ANY($1::uuid[])', [triggers.splice(0)]);
    await client.query('DELETE FROM sessions WHERE id = ANY($1::text[])', [sessions.splice(0)]);
    await client.query('DELETE FROM kdag.jobs WHERE id = ANY($1::uuid[])', [jobs.splice(0)]);
  });
  afterAll(async () => { await client.end(); });

  it('expires all finished statuses, preserving active runs, recent reruns, queues, and the exact boundary', async () => {
    const expired = await Promise.all(['completed', 'failed', 'canceled'].map(status => job(status)));
    const protectedJobs = await Promise.all(['pending', 'queued', 'running'].map(status => job(status, null)));
    protectedJobs.push(await job('completed', boundary), await job('completed', now), await job('completed', null));
    const rerun = await job();
    await client.query("INSERT INTO kdag.job_runs (job_id, status) VALUES ($1, 'running')", [rerun.id]);
    protectedJobs.push(rerun);
    const queued = await job();
    await client.query('INSERT INTO kdag.job_queue (job_id, run_id) VALUES ($1, $2)', [queued.id, queued.runId]);
    protectedJobs.push(queued);
    await cleanupJobHistory(now);
    for (const j of expired) expect(await exists(j.id)).toBe(false);
    for (const j of protectedJobs) expect(await exists(j.id)).toBe(true);
    // Repeated sweeps remain safe.
    await cleanupJobHistory(now);
    for (const j of protectedJobs) expect(await exists(j.id)).toBe(true);
  });

  it('skips a run locked by a concurrent retry, then preserves its new running state', async () => {
    const j = await job('failed');
    const retry = new Client({ connectionString: TEST_DATABASE_URL });
    await retry.connect();
    try {
      await retry.query('BEGIN');
      await retry.query('SELECT id FROM kdag.job_runs WHERE id = $1 FOR UPDATE', [j.runId]);
      await cleanupJobHistory(now);
      expect(await exists(j.id)).toBe(true);
      await retry.query("UPDATE kdag.job_runs SET status = 'running', completed_at = NULL WHERE id = $1", [j.runId]);
      await retry.query('COMMIT');
      await cleanupJobHistory(now);
      expect(await exists(j.id)).toBe(true);
    } finally {
      await retry.query('ROLLBACK');
      await retry.end();
    }
  });

  it('preserves archived summaries and current pointers while removing their jobs', async () => {
    const j = await job();
    const sessionId = randomUUID();
    sessions.push(sessionId);
    await client.query("INSERT INTO sessions (id, assistant_id, file_path) VALUES ($1, $2, '/tmp/retention.jsonl')", [sessionId, assistantId]);
    const s = await client.query(`INSERT INTO session_summary_snapshots (session_id, job_run_id, content, chunk_count)
      VALUES ($1, $2, 'durable archive', 7) RETURNING id`, [sessionId, j.runId]);
    await client.query('INSERT INTO session_summaries (session_id, current_snapshot_id) VALUES ($1, $2)', [sessionId, s.rows[0].id]);
    await cleanupJobHistory(now);
    expect(await exists(j.id)).toBe(false);
    const summary = await client.query(`SELECT s.job_run_id, s.content, s.chunk_count, s.assistant_handle
      FROM session_summary_snapshots s JOIN session_summaries p ON p.current_snapshot_id = s.id WHERE p.session_id = $1`, [sessionId]);
    expect(summary.rows[0]).toMatchObject({ job_run_id: null, content: 'durable archive', chunk_count: 7, assistant_handle: 'claude-code' });
  });

  it('prunes expired fire history while retaining scheduler anchors and trigger dedupe state', async () => {
    const schedule = (await client.query(`INSERT INTO kdag.schedules
      (name, cron_expression, timezone, job_definition_id, kdag_job_request, next_run_at)
      VALUES ('retention', '@every 1m', 'UTC', $1, '{}', NOW()) RETURNING id`, [definitionId])).rows[0].id;
    schedules.push(schedule);
    const oldFire = (await client.query(`INSERT INTO kdag.schedule_fires (schedule_id, occurrence_at, status, resolved_at)
      VALUES ($1, $2, 'queued', $2) RETURNING id`, [schedule, new Date(old.getTime() - 60_000)])).rows[0].id;
    const anchor = (await client.query(`INSERT INTO kdag.schedule_fires (schedule_id, occurrence_at, status, resolved_at)
      VALUES ($1, $2, 'queued', $2) RETURNING id`, [schedule, old])).rows[0].id;
    const claimed = (await client.query(`INSERT INTO kdag.schedule_fires (schedule_id, occurrence_at, status, claimed_at)
      VALUES ($1, $2, 'claimed', $2) RETURNING id`, [schedule, new Date(old.getTime() - 120_000)])).rows[0].id;
    const trigger = (await client.query(`INSERT INTO kdag.triggers
      (name, condition_type, condition_config, debounce_seconds, job_definition_id, kdag_job_request)
      VALUES ('retention', 'archived_snapshot_count_per_session', '{}', 600, $1, '{}') RETURNING id`, [definitionId])).rows[0].id;
    triggers.push(trigger);
    const advisory = (await client.query(`INSERT INTO kdag.triggers
      (name, condition_type, condition_config, debounce_seconds, action_type)
      VALUES ('retention advisory', 'session_context_threshold', '{}', 600, 'notification') RETURNING id`)).rows[0].id;
    triggers.push(advisory);
    async function fire(triggerId: string, window: Date, status = 'queued') {
      return (await client.query(`INSERT INTO kdag.trigger_fires
        (trigger_id, dedupe_key, debounce_window_start, status, resolved_at)
        VALUES ($1, $2, $3, $4, $5) RETURNING id`, [triggerId, randomUUID(), window, status, old])).rows[0].id;
    }
    const expired = await fire(trigger, new Date(old.getTime() - 600_000));
    const liveWindow = await fire(trigger, now);
    const notified = await fire(advisory, new Date(0), 'notified');
    const inflight = await fire(trigger, old, 'claimed');
    await cleanupJobHistory(now);
    const remainingSchedules = (await client.query('SELECT id FROM kdag.schedule_fires WHERE schedule_id = $1', [schedule])).rows.map(r => r.id);
    expect(remainingSchedules).not.toContain(oldFire);
    expect(remainingSchedules).toEqual(expect.arrayContaining([anchor, claimed]));
    const remainingTriggers = (await client.query('SELECT id FROM kdag.trigger_fires WHERE trigger_id = ANY($1::uuid[])', [[trigger, advisory]])).rows.map(r => r.id);
    expect(remainingTriggers).not.toContain(expired);
    expect(remainingTriggers).toEqual(expect.arrayContaining([liveWindow, notified, inflight]));
  });

  it('upgrades only the shipped keepalive timing and preserves installation preferences', async () => {
    const sql = (await readFile(new URL('../../db/migrate/migrations/20261021190000_upgrade_keepalive_schedule.sql', import.meta.url), 'utf8')).split('-- UP')[1].split('-- DOWN')[0];
    const id = '01a13597-a080-7338-94b7-6e1040734d99';
    await client.query('BEGIN');
    try {
      await client.query('DELETE FROM kdag.schedules WHERE id = $1', [id]);
      await client.query(`INSERT INTO kdag.schedules
        (id, name, cron_expression, timezone, job_definition_id, kdag_job_request, next_run_at, enabled)
        VALUES ($1, 'Ping Active Sessions every 55 minutes', '@every 55m', 'America/Chicago', $2,
          '{"definition_key":"ping-active-sessions","inputs":{"targets":"custom recipients"}}', NOW() + INTERVAL '55 minutes', false)`, [id, definitionId]);
      await client.query(sql);
      const result = (await client.query('SELECT * FROM kdag.schedules WHERE id = $1', [id])).rows[0];
      expect(result).toMatchObject({ name: 'Check session freshness every minute', cron_expression: '@every 1m', enabled: false, timezone: 'America/Chicago', kdag_job_request: { inputs: { targets: 'custom recipients' } } });
      await client.query("UPDATE kdag.schedules SET cron_expression = '@every 17m', name = 'Custom timing' WHERE id = $1", [id]);
      await client.query(sql);
      expect((await client.query('SELECT cron_expression, name FROM kdag.schedules WHERE id = $1', [id])).rows[0]).toMatchObject({ cron_expression: '@every 17m', name: 'Custom timing' });
    } finally {
      await client.query('ROLLBACK');
    }
  });
});
