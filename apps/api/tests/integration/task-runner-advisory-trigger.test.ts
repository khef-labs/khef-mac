import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { Client } from 'pg';
import crypto from 'node:crypto';
import { setupTestDb, TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

const postOsBannerMock = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../../src/services/os-notify', () => ({
  postOsBanner: postOsBannerMock,
}));

import { processTriggers } from '../../src/services/task-runner/triggers';
import { getNotification, clearNotification } from '../../src/services/notifications';

// processTriggers notification (advisory) branch — auto-summarize v2 Phase 1.
// A notification trigger raises an in-app notification, records a 'notified'
// fire, and NEVER creates a kdag job/run. Cycle-identity dedupe is enforced via
// the constant window + dedupe_key.

describe('processTriggers — notification (advisory) action', () => {
  let client: Client;
  let assistantId: string;
  let jobTypeId: number;
  const sessionUuids: string[] = [];
  const triggerIds: string[] = [];
  const raisedNotificationIds: string[] = [];

  const THRESHOLD = 650000;

  async function newSession(label: string, contextTokens: number): Promise<{ dbId: string; fileUuid: string }> {
    const fileUuid = crypto.randomUUID();
    sessionUuids.push(fileUuid);
    const res = await client.query<{ id: string }>(
      `INSERT INTO sessions (session_id, assistant_id, file_path, status, context_window_tokens, nickname)
       VALUES ($1, $2, $3, 'active', $4, $5) RETURNING id`,
      [fileUuid, assistantId, `/tmp/test-advisory-${label}-${fileUuid}.jsonl`, contextTokens, label]
    );
    return { dbId: res.rows[0].id, fileUuid };
  }

  async function createAdvisoryTrigger(sessionFileUuid: string): Promise<string> {
    const row = await client.query<{ id: string }>(
      `INSERT INTO kdag.triggers
         (name, enabled, condition_type, condition_config, debounce_seconds,
          action_type, job_definition_id, kdag_job_request, notify_on_completion)
       VALUES ($1, true, 'session_context_threshold', $2::jsonb, 600,
               'notification', NULL, NULL, true)
       RETURNING id`,
      [
        `advisory-${sessionFileUuid.slice(0, 8)}`,
        JSON.stringify({ scope: 'session', session_id: sessionFileUuid, threshold_tokens: THRESHOLD }),
      ]
    );
    triggerIds.push(row.rows[0].id);
    return row.rows[0].id;
  }

  async function addCompaction(sessionDbId: string, chunkIndex: number): Promise<void> {
    await client.query(
      `INSERT INTO session_compactions (session_id, chunk_index, kind, content, event_at)
       VALUES ($1, $2, 'continuation', 'continued compaction marker', NOW())`,
      [sessionDbId, chunkIndex]
    );
  }

  async function fireRowsFor(triggerId: string) {
    const rows = await client.query<{ status: string; dedupe_key: string; job_id: string | null; run_id: string | null }>(
      `SELECT status, dedupe_key, job_id, run_id FROM kdag.trigger_fires WHERE trigger_id = $1 ORDER BY claimed_at ASC`,
      [triggerId]
    );
    return rows.rows;
  }

  beforeAll(async () => {
    await setupTestDb();
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    const a = await client.query<{ id: string }>("SELECT id FROM assistants WHERE handle = 'claude-code'");
    assistantId = a.rows[0].id;
    const jt = await client.query<{ id: number }>("SELECT id FROM kdag.job_types WHERE key = 'session_summary'");
    jobTypeId = jt.rows[0].id;
  });

  afterAll(async () => {
    for (const id of raisedNotificationIds) clearNotification(id);
    if (triggerIds.length > 0) {
      await client.query('DELETE FROM kdag.triggers WHERE id = ANY($1::uuid[])', [triggerIds]);
    }
    if (sessionUuids.length > 0) {
      await client.query('DELETE FROM sessions WHERE session_id = ANY($1::varchar[])', [sessionUuids]);
    }
    await client.end();
  });

  beforeEach(async () => {
    // Disable every OTHER trigger so each test's processTriggers run only
    // exercises the trigger it created (other suites' seeded triggers stay out).
    await client.query(`UPDATE kdag.triggers SET enabled = false`);
    postOsBannerMock.mockClear();
  });

  it('raises a notification, records a notified fire, and creates no job', async () => {
    const { dbId, fileUuid } = await newSession('basic', 700000);
    const triggerId = await createAdvisoryTrigger(fileUuid);
    await client.query(`UPDATE kdag.triggers SET enabled = true WHERE id = $1`, [triggerId]);

    const jobsBefore = await client.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM kdag.jobs`);

    const result = await processTriggers();
    expect(result.firesNotified).toBeGreaterThanOrEqual(1);
    expect(result.firesQueued).toBe(0);

    const fires = await fireRowsFor(triggerId);
    expect(fires).toHaveLength(1);
    expect(fires[0].status).toBe('notified');
    expect(fires[0].job_id).toBeNull();
    expect(fires[0].run_id).toBeNull();

    // No job/run created by the advisory.
    const jobsAfter = await client.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM kdag.jobs`);
    expect(jobsAfter.rows[0].count).toBe(jobsBefore.rows[0].count);

    // Notification raised under the deterministic id.
    const notifId = `trigger:${triggerId}:${fires[0].dedupe_key}`;
    raisedNotificationIds.push(notifId);
    const notif = getNotification(notifId);
    expect(notif).toBeDefined();
    expect(notif!.kind).toBe('session.context.advisory');
    expect(notif!.severity).toBe('warning');
    expect(notif!.meta?.session_db_id).toBe(dbId);
  });

  it('does not re-notify within the same cycle (dedupe)', async () => {
    const { fileUuid } = await newSession('dedupe', 700000);
    const triggerId = await createAdvisoryTrigger(fileUuid);
    await client.query(`UPDATE kdag.triggers SET enabled = true WHERE id = $1`, [triggerId]);

    await processTriggers();
    await processTriggers(); // same cycle — should be skipped, not re-fired

    const fires = await fireRowsFor(triggerId);
    expect(fires).toHaveLength(1);
    expect(fires[0].status).toBe('notified');
    raisedNotificationIds.push(`trigger:${triggerId}:${fires[0].dedupe_key}`);
  });

  it('fires a fresh advisory after a /compact changes the cycle identity', async () => {
    const { dbId, fileUuid } = await newSession('regrow', 700000);
    const triggerId = await createAdvisoryTrigger(fileUuid);
    await client.query(`UPDATE kdag.triggers SET enabled = true WHERE id = $1`, [triggerId]);

    await processTriggers(); // first crossing → compaction:none

    // A /compact lands → cycle identity changes → fresh advisory.
    await addCompaction(dbId, 12);
    await processTriggers();

    const fires = await fireRowsFor(triggerId);
    expect(fires).toHaveLength(2);
    expect(fires.every(f => f.status === 'notified')).toBe(true);
    const keys = fires.map(f => f.dedupe_key);
    // dedupe key carries the threshold suffix now; match the compaction segment.
    expect(keys.some(k => k.includes(':compaction:none:'))).toBe(true);
    expect(keys.some(k => k.includes(':compaction:12:'))).toBe(true);
    for (const f of fires) raisedNotificationIds.push(`trigger:${triggerId}:${f.dedupe_key}`);
  });
});
