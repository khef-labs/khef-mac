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
      `INSERT INTO sessions (id, assistant_id, file_path, status, context_window_tokens, nickname)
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

  /** Land a current summary covering `chunkCount` chunks. */
  async function setCurrentSummary(sessionDbId: string, chunkCount: number): Promise<void> {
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
       VALUES ($1, $2, 'summary', $3) RETURNING id`,
      [sessionDbId, run.rows[0].id, chunkCount]
    );
    await client.query(
      `INSERT INTO session_summaries (session_id, current_snapshot_id, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (session_id) DO UPDATE SET current_snapshot_id = EXCLUDED.current_snapshot_id`,
      [sessionDbId, snap.rows[0].id]
    );
  }

  /** Record a /compact. `agoMs` backdates both event_at and created_at — the
   *  recent-compaction suppression silences the advisory for a /compact that
   *  just landed, so a test about the NEXT cycle must age it past that window. */
  async function addCompaction(sessionDbId: string, chunkIndex: number, agoMs = 0): Promise<void> {
    const at = new Date(Date.now() - agoMs).toISOString();
    await client.query(
      `INSERT INTO session_compactions (session_id, chunk_index, kind, content, event_at, created_at)
       VALUES ($1, $2, 'continuation', 'continued compaction marker', $3::timestamptz, $3::timestamptz)`,
      [sessionDbId, chunkIndex, at]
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
      await client.query('DELETE FROM sessions WHERE id = ANY($1::varchar[])', [sessionUuids]);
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
    expect(notif!.meta?.session_id).toBe(dbId);
    // The retired twins must not come back on the real notification the producer emits --
    // asserting the canonical field alone would not catch a regression that re-adds them.
    expect(notif!.meta).not.toHaveProperty('session_db_id');
    expect(notif!.meta).not.toHaveProperty('session_file_uuid');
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

    // A /compact landed and the session has since climbed back to 700k. Aged
    // past the recent-compaction suppression window — a just-landed /compact is
    // deliberately silent (advising a compact the user just did was the bug).
    await addCompaction(dbId, 12, 7200_000);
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

  it('does not advise right after a /compact — the post-compact false alarm', async () => {
    // The reported bug end to end: the advisory arrived while catching up after
    // /compact, telling the user to summarize before a compact they had just
    // done. A compaction inside the suppression window must produce no fire.
    const { dbId, fileUuid } = await newSession('just-compacted', 700000);
    const triggerId = await createAdvisoryTrigger(fileUuid);
    await client.query(`UPDATE kdag.triggers SET enabled = true WHERE id = $1`, [triggerId]);

    await setCurrentSummary(dbId, 40);
    await addCompaction(dbId, 40); // just now
    await processTriggers();

    const fires = await fireRowsFor(triggerId);
    expect(fires).toHaveLength(0);
  });
});
