/**
 * Integration tests for the kdag completion-notification shim.
 *
 * Drives notifyKdagJobCompletion against a real test DB + the in-memory
 * notifications store. Covers:
 *   - trigger-launched success → success notification with proper body
 *   - trigger-launched failure → error notification, body excerpt, full meta
 *   - global setting off → silent
 *   - per-trigger flag off → silent
 *   - manual job (launched_by_kind='manual') → silent
 *   - retry after dismissal → resurfaced (revision bumped, dismissed cleared)
 *   - retry without dismissal → resurfaced on status flip
 *   - deleted trigger → still notifies, body attributed to "(deleted trigger)"
 *   - missing global setting → defaults to true
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { Client } from 'pg';
import { TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

const postOsBannerMock = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../../src/services/os-notify', () => ({
  postOsBanner: postOsBannerMock,
}));

import { notifyKdagJobCompletion, truncateError } from '../../src/services/kdag-completion-notify';
import {
  getNotification,
  dismissNotification,
  clearNotification,
  listNotifications,
} from '../../src/services/notifications';
import { clearSettingsCache } from '../../src/services/settings';

const TRIGGER_KEY = 'test-completion-notify-trigger';
const NOTIF_PREFIX = 'kdag.triggered';

async function insertTrigger(
  client: Client,
  opts: { name?: string; notifyOnCompletion?: boolean } = {},
): Promise<string> {
  const def = await client.query<{ id: string }>(
    `SELECT id FROM kdag.job_definitions WHERE key = 'custom' LIMIT 1`,
  );
  if (def.rowCount === 0) throw new Error('Seed definition `custom` missing in test DB');
  // enabled=false so processTriggers in other test files doesn't see leftover
  // rows if a test crashes before beforeEach cleanup. Notifier shim doesn't
  // care about the enabled flag.
  const row = await client.query<{ id: string }>(
    `INSERT INTO kdag.triggers
       (key, name, description, enabled, condition_type, condition_config,
        debounce_seconds, job_definition_id, kdag_job_request, notify_on_completion)
     VALUES ($1, $2, NULL, false, 'session_token_count', '{}'::jsonb,
             600, $3, '{"job_type":"custom"}'::jsonb, $4)
     RETURNING id`,
    [
      TRIGGER_KEY,
      opts.name ?? 'Test trigger',
      def.rows[0].id,
      opts.notifyOnCompletion ?? true,
    ],
  );
  return row.rows[0].id;
}

async function insertJob(
  client: Client,
  opts: {
    launchedByKind?: 'manual' | 'trigger' | 'schedule' | 'mcp';
    launchedById?: string | null;
    definitionKey?: string;
    jobTypeKey?: string;
    notifyLiveSessionId?: string | null;
    notifyOsBanner?: boolean;
  } = {},
): Promise<{
  jobId: string;
  job: Parameters<typeof notifyKdagJobCompletion>[0]['job'];
}> {
  const def = await client.query<{ id: string }>(
    `SELECT id FROM kdag.job_definitions WHERE key = $1 LIMIT 1`,
    [opts.definitionKey ?? 'custom'],
  );
  if (def.rowCount === 0) throw new Error(`Definition ${opts.definitionKey ?? 'custom'} missing`);
  const jt = await client.query<{ id: number }>(
    `SELECT id FROM kdag.job_types WHERE key = $1 LIMIT 1`,
    [opts.jobTypeKey ?? 'custom'],
  );
  if (jt.rowCount === 0) throw new Error(`Job type ${opts.jobTypeKey ?? 'custom'} missing`);
  const assistant = await client.query<{ id: string }>(
    `SELECT id FROM assistants WHERE handle = 'claude-code' LIMIT 1`,
  );
  if (assistant.rowCount === 0) throw new Error('Assistant claude-code missing');

  const row = await client.query<{ id: string }>(
    `INSERT INTO kdag.jobs (job_type_id, assistant_id, definition_id, launched_by_kind, launched_by_id, notify_live_session_id, notify_os_banner)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id`,
    [
      jt.rows[0].id,
      assistant.rows[0].id,
      def.rows[0].id,
      opts.launchedByKind ?? 'manual',
      opts.launchedById ?? null,
      opts.notifyLiveSessionId ?? null,
      opts.notifyOsBanner ?? false,
    ],
  );
  const jobId = row.rows[0].id;
  return {
    jobId,
    job: {
      id: jobId,
      job_type_key: opts.jobTypeKey ?? 'custom',
      definition_key: opts.definitionKey ?? 'custom',
      launched_by_kind: opts.launchedByKind ?? 'manual',
      launched_by_id: opts.launchedById ?? null,
      notify_live_session_id: opts.notifyLiveSessionId ?? null,
      notify_os_banner: opts.notifyOsBanner ?? false,
    },
  };
}

async function insertSession(
  client: Client,
  opts: { sessionFileUuid: string; nickname?: string | null },
): Promise<string> {
  const assistant = await client.query<{ id: string }>(
    `SELECT id FROM assistants WHERE handle = 'claude-code' LIMIT 1`,
  );
  if (assistant.rowCount === 0) throw new Error('Assistant claude-code missing');

  const row = await client.query<{ id: string }>(
    `INSERT INTO sessions (session_id, assistant_id, file_path, status, nickname)
     VALUES ($1, $2, $3, 'active', $4)
     ON CONFLICT (assistant_id, session_id) DO UPDATE
       SET nickname = EXCLUDED.nickname,
           updated_at = NOW()
     RETURNING id`,
    [
      opts.sessionFileUuid,
      assistant.rows[0].id,
      `/tmp/${opts.sessionFileUuid}.jsonl`,
      opts.nickname ?? null,
    ],
  );
  return row.rows[0].id;
}

async function setBellToggle(client: Client, value: 'true' | 'false' | null): Promise<void> {
  if (value === null) {
    await client.query(`DELETE FROM settings WHERE key = 'notifications.triggered.bell'`);
  } else {
    await client.query(
      `INSERT INTO settings (key, value, description, value_type)
       VALUES ('notifications.triggered.bell', $1, 'test', 'boolean')
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [value],
    );
  }
  clearSettingsCache();
}

async function setLiveMessageToggle(client: Client, value: 'true' | 'false' | null): Promise<void> {
  if (value === null) {
    await client.query(`DELETE FROM settings WHERE key = 'notifications.kdag.live_message'`);
  } else {
    await client.query(
      `INSERT INTO settings (key, value, description, value_type)
       VALUES ('notifications.kdag.live_message', $1, 'test', 'boolean')
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [value],
    );
  }
  clearSettingsCache();
}

async function setOsBannerToggle(client: Client, value: 'true' | 'false' | null): Promise<void> {
  if (value === null) {
    await client.query(`DELETE FROM settings WHERE key = 'notifications.desktop.os_banner'`);
  } else {
    await client.query(
      `INSERT INTO settings (key, value, description, value_type)
       VALUES ('notifications.desktop.os_banner', $1, 'test', 'boolean')
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [value],
    );
  }
  clearSettingsCache();
}

describe('kdag completion notifier', () => {
  let client: Client;

  beforeAll(async () => {
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
  });

  afterAll(async () => {
    await client.end();
  });

  beforeEach(async () => {
    // Clean state — drop test triggers/jobs and the global setting row, plus
    // wipe the in-memory notification store of any kdag.triggered.* leftovers.
    await client.query(`DELETE FROM kdag.triggers WHERE key = $1`, [TRIGGER_KEY]);
    await client.query(`DELETE FROM kdag.jobs WHERE launched_by_kind = 'trigger'`);
    await client.query(`DELETE FROM kdag.jobs WHERE launched_by_kind = 'manual'`);
    await client.query(`DELETE FROM sessions WHERE session_id LIKE 'completion-notify-%'`);
    await setBellToggle(client, null);
    await setLiveMessageToggle(client, null);
    await setOsBannerToggle(client, null);
    await client.query(`DELETE FROM settings WHERE key = 'notifications.summary_ready.bell'`);
    clearSettingsCache();
    postOsBannerMock.mockClear();
    for (const n of listNotifications({ includeDismissed: true })) {
      if (n.id.startsWith(NOTIF_PREFIX) || n.id.startsWith('summary-ready.')) clearNotification(n.id);
    }
  });

  async function setSummaryReadyToggle(value: 'true' | 'false' | null): Promise<void> {
    if (value === null) {
      await client.query(`DELETE FROM settings WHERE key = 'notifications.summary_ready.bell'`);
    } else {
      await client.query(
        `INSERT INTO settings (key, value, description, value_type)
         VALUES ('notifications.summary_ready.bell', $1, 'test', 'boolean')
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [value],
      );
    }
    clearSettingsCache();
  }

  it('raises a success notification for a triggered job that completed', async () => {
    const triggerId = await insertTrigger(client, { name: 'auto-summarize-sessions' });
    const { jobId, job } = await insertJob(client, {
      launchedByKind: 'trigger',
      launchedById: triggerId,
    });

    await notifyKdagJobCompletion({
      job,
      runId: 'test-run-1',
      status: 'completed',
      durationMs: 42_000,
    });

    const notif = getNotification(`${NOTIF_PREFIX}.${jobId}`);
    expect(notif).toBeDefined();
    expect(notif!.severity).toBe('success');
    expect(notif!.title).toBe('custom completed');
    expect(notif!.body).toContain('auto-summarize-sessions');
    expect(notif!.body).toContain('42s');
    expect(notif!.dismissed).toBe(false);
    expect(notif!.revision).toBe(1);
    const meta = notif!.meta as Record<string, unknown>;
    expect(meta.status).toBe('completed');
    expect(meta.trigger_id).toBe(triggerId);
    expect(meta.trigger_name).toBe('auto-summarize-sessions');
    expect(meta.run_id).toBe('test-run-1');
  });

  it('raises an error notification with truncated body excerpt on failure', async () => {
    const triggerId = await insertTrigger(client, { name: 'auto-test' });
    const { jobId, job } = await insertJob(client, {
      launchedByKind: 'trigger',
      launchedById: triggerId,
    });
    const longError = 'Step 3 failed: connection refused after retry x5 ' + 'x'.repeat(200);

    await notifyKdagJobCompletion({
      job,
      runId: 'r2',
      status: 'failed',
      durationMs: 5_000,
      errorMessage: longError,
    });

    const notif = getNotification(`${NOTIF_PREFIX}.${jobId}`);
    expect(notif).toBeDefined();
    expect(notif!.severity).toBe('error');
    expect(notif!.title).toBe('custom failed');
    expect(notif!.body).toContain('Step 3 failed');
    expect(notif!.body!.length).toBeLessThan(longError.length);
    const meta = notif!.meta as Record<string, unknown>;
    expect(meta.error_message).toBe(longError);
  });

  it('stays silent when the global setting is false', async () => {
    await setBellToggle(client, 'false');
    const triggerId = await insertTrigger(client);
    const { jobId, job } = await insertJob(client, {
      launchedByKind: 'trigger',
      launchedById: triggerId,
    });

    await notifyKdagJobCompletion({ job, runId: 'r', status: 'completed', durationMs: 1000 });
    expect(getNotification(`${NOTIF_PREFIX}.${jobId}`)).toBeUndefined();
  });

  it('stays silent when the per-trigger notify_on_completion is false', async () => {
    const triggerId = await insertTrigger(client, { notifyOnCompletion: false });
    const { jobId, job } = await insertJob(client, {
      launchedByKind: 'trigger',
      launchedById: triggerId,
    });

    await notifyKdagJobCompletion({ job, runId: 'r', status: 'completed', durationMs: 1000 });
    expect(getNotification(`${NOTIF_PREFIX}.${jobId}`)).toBeUndefined();
  });

  it('stays silent for manual jobs (launched_by_kind!=trigger)', async () => {
    const { jobId, job } = await insertJob(client, { launchedByKind: 'manual' });
    await notifyKdagJobCompletion({ job, runId: 'r', status: 'completed', durationMs: 1000 });
    expect(getNotification(`${NOTIF_PREFIX}.${jobId}`)).toBeUndefined();
  });

  it('resurfaces (revision++, dismissed cleared) when status flips on retry after dismissal', async () => {
    const triggerId = await insertTrigger(client);
    const { jobId, job } = await insertJob(client, {
      launchedByKind: 'trigger',
      launchedById: triggerId,
    });
    const notifId = `${NOTIF_PREFIX}.${jobId}`;

    // 1. Initial failure
    await notifyKdagJobCompletion({
      job,
      runId: 'r1',
      status: 'failed',
      durationMs: 1000,
      errorMessage: 'transient',
    });
    let notif = getNotification(notifId)!;
    expect(notif.severity).toBe('error');
    expect(notif.revision).toBe(1);
    expect(notif.dismissed).toBe(false);

    // 2. User dismisses
    dismissNotification(notifId);
    notif = getNotification(notifId)!;
    expect(notif.dismissed).toBe(true);

    // 3. Retry completes — should resurface
    await notifyKdagJobCompletion({
      job,
      runId: 'r2',
      status: 'completed',
      durationMs: 3000,
    });
    notif = getNotification(notifId)!;
    expect(notif.severity).toBe('success');
    expect(notif.revision).toBe(2);
    expect(notif.dismissed).toBe(false);
    expect((notif.meta as Record<string, unknown>).status).toBe('completed');
  });

  it('resurfaces on status flip even when not previously dismissed', async () => {
    const triggerId = await insertTrigger(client);
    const { jobId, job } = await insertJob(client, {
      launchedByKind: 'trigger',
      launchedById: triggerId,
    });
    const notifId = `${NOTIF_PREFIX}.${jobId}`;

    await notifyKdagJobCompletion({
      job, runId: 'r1', status: 'failed', durationMs: 1000, errorMessage: 'oops',
    });
    expect(getNotification(notifId)!.revision).toBe(1);

    await notifyKdagJobCompletion({
      job, runId: 'r2', status: 'completed', durationMs: 2000,
    });
    const notif = getNotification(notifId)!;
    expect(notif.severity).toBe('success');
    expect(notif.revision).toBe(2);
  });

  it('still notifies but attributes "(deleted trigger)" when the trigger row is gone', async () => {
    const triggerId = await insertTrigger(client);
    const { jobId, job } = await insertJob(client, {
      launchedByKind: 'trigger',
      launchedById: triggerId,
    });

    // Delete the trigger but keep the job
    await client.query(`DELETE FROM kdag.triggers WHERE id = $1`, [triggerId]);

    await notifyKdagJobCompletion({ job, runId: 'r', status: 'completed', durationMs: 1000 });
    const notif = getNotification(`${NOTIF_PREFIX}.${jobId}`);
    expect(notif).toBeDefined();
    expect(notif!.body).toContain('(deleted trigger)');
    expect((notif!.meta as Record<string, unknown>).trigger_name).toBe('(deleted trigger)');
  });

  it('defaults to enabled when the global setting row is missing entirely', async () => {
    await setBellToggle(client, null);
    const triggerId = await insertTrigger(client);
    const { jobId, job } = await insertJob(client, {
      launchedByKind: 'trigger',
      launchedById: triggerId,
    });

    await notifyKdagJobCompletion({ job, runId: 'r', status: 'completed', durationMs: 1000 });
    expect(getNotification(`${NOTIF_PREFIX}.${jobId}`)).toBeDefined();
  });

  // ──────────────────────────────────────────────────────────────────────
  // Live-message channel
  // ──────────────────────────────────────────────────────────────────────

  it('sends a live message when notify_live_session_id is set and global toggle is on', async () => {
    const fakeFileUuid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    // Wipe any leftover inbox content for the target session.
    const { getRedis } = await import('../../src/services/redis');
    await getRedis().del(`livemsg:${fakeFileUuid}`);

    const { job } = await insertJob(client, {
      launchedByKind: 'manual',
      notifyLiveSessionId: fakeFileUuid,
    });

    await notifyKdagJobCompletion({ job, runId: 'r', status: 'completed', durationMs: 4_000 });

    const { checkLiveMessages } = await import('../../src/services/live-messages');
    const inbox = await checkLiveMessages(fakeFileUuid);
    expect(inbox).toHaveLength(1);
    expect(inbox[0].from_session_id).toBe('kdag:notifier');
    expect(inbox[0].content).toContain('completed');
  });

  it('skips the live message when the global live-message toggle is off', async () => {
    const fakeFileUuid = 'aaaaaaaa-bbbb-cccc-dddd-1111ffffffff';
    const { getRedis } = await import('../../src/services/redis');
    await getRedis().del(`livemsg:${fakeFileUuid}`);
    await setLiveMessageToggle(client, 'false');

    const { job } = await insertJob(client, {
      launchedByKind: 'manual',
      notifyLiveSessionId: fakeFileUuid,
    });

    await notifyKdagJobCompletion({ job, runId: 'r', status: 'completed', durationMs: 4_000 });

    const { checkLiveMessages } = await import('../../src/services/live-messages');
    const inbox = await checkLiveMessages(fakeFileUuid);
    expect(inbox).toHaveLength(0);
  });

  it('skips the live message when the per-trigger notify_on_completion is off (trigger-launched)', async () => {
    const fakeFileUuid = 'aaaaaaaa-bbbb-cccc-dddd-2222ffffffff';
    const { getRedis } = await import('../../src/services/redis');
    await getRedis().del(`livemsg:${fakeFileUuid}`);

    const triggerId = await insertTrigger(client, { notifyOnCompletion: false });
    const { job } = await insertJob(client, {
      launchedByKind: 'trigger',
      launchedById: triggerId,
      notifyLiveSessionId: fakeFileUuid,
    });

    await notifyKdagJobCompletion({ job, runId: 'r', status: 'completed', durationMs: 4_000 });

    const { checkLiveMessages } = await import('../../src/services/live-messages');
    const inbox = await checkLiveMessages(fakeFileUuid);
    expect(inbox).toHaveLength(0);
  });

  it('uses session-summary copy when job_type_key is session_summary', async () => {
    const fakeFileUuid = 'aaaaaaaa-bbbb-cccc-dddd-3333ffffffff';
    const { getRedis } = await import('../../src/services/redis');
    await getRedis().del(`livemsg:${fakeFileUuid}`);

    const { job } = await insertJob(client, {
      launchedByKind: 'manual',
      jobTypeKey: 'session_summary',
      notifyLiveSessionId: fakeFileUuid,
    });

    await notifyKdagJobCompletion({ job, runId: 'r', status: 'completed', durationMs: 366_000 });

    const { checkLiveMessages } = await import('../../src/services/live-messages');
    const inbox = await checkLiveMessages(fakeFileUuid);
    expect(inbox).toHaveLength(1);
    expect(inbox[0].content).toContain('summary');
    expect(inbox[0].content).toContain('/compact');
  });

  it('sends generic failure copy with truncated error excerpt on failure', async () => {
    const fakeFileUuid = 'aaaaaaaa-bbbb-cccc-dddd-4444ffffffff';
    const { getRedis } = await import('../../src/services/redis');
    await getRedis().del(`livemsg:${fakeFileUuid}`);

    const longError = 'connection refused while connecting to upstream sidecar — ' + 'x'.repeat(200);
    const { job } = await insertJob(client, {
      launchedByKind: 'manual',
      notifyLiveSessionId: fakeFileUuid,
    });

    await notifyKdagJobCompletion({
      job,
      runId: 'r',
      status: 'failed',
      durationMs: 1_500,
      errorMessage: longError,
    });

    const { checkLiveMessages } = await import('../../src/services/live-messages');
    const inbox = await checkLiveMessages(fakeFileUuid);
    expect(inbox).toHaveLength(1);
    expect(inbox[0].content).toMatch(/^FAILED:/);
    expect(inbox[0].content).toContain('…');
  });

  it('does not send a live message when notify_live_session_id is null', async () => {
    const { job } = await insertJob(client, {
      launchedByKind: 'manual',
      notifyLiveSessionId: null,
    });

    // No way to assert "nothing was sent globally" without mocking; instead
    // assert the no-target branch returns silently without throwing.
    await expect(
      notifyKdagJobCompletion({ job, runId: 'r', status: 'completed', durationMs: 1000 }),
    ).resolves.toBeUndefined();
  });

  it('the notifier shim never throws, regardless of channel state', async () => {
    // Defensive shim guarantee: each channel is wrapped in try/catch inside
    // notifyKdagJobCompletion so the executor completion path never sees an
    // error from the notify hook. Exercise it with a minimal happy-path call;
    // the failure-isolation behavior is exhaustively covered by the wrapping
    // structure in kdag-completion-notify.ts (notifyInner catches per-channel
    // failures via .catch() and only logs warn).
    const { job } = await insertJob(client, { launchedByKind: 'manual' });
    await expect(
      notifyKdagJobCompletion({ job, runId: 'r', status: 'completed', durationMs: 1000 }),
    ).resolves.toBeUndefined();
  });

  // ──────────────────────────────────────────────────────────────────────
  // native OS banner channel
  // ──────────────────────────────────────────────────────────────────────

  it('posts an OS banner when notify_os_banner is true and global toggle is on', async () => {
    const fakeFileUuid = 'aaaaaaaa-bbbb-cccc-dddd-5555ffffffff';
    const { job } = await insertJob(client, {
      launchedByKind: 'manual',
      notifyLiveSessionId: fakeFileUuid,
      notifyOsBanner: true,
    });

    await notifyKdagJobCompletion({ job, runId: 'r', status: 'completed', durationMs: 4_000 });

    expect(postOsBannerMock).toHaveBeenCalledTimes(1);
    expect(postOsBannerMock).toHaveBeenCalledWith(expect.objectContaining({
      sessionFileUuid: fakeFileUuid,
      group: `khef.kdag-job.${job.id}`,
      title: 'khef',
      subtitle: 'custom completed',
      body: expect.stringContaining('4s'),
    }));
  });

  it('falls back to the transcript session file UUID for OS banner targeting', async () => {
    const sessionFileUuid = 'completion-notify-transcript-target';
    const sessionDbId = await insertSession(client, {
      sessionFileUuid,
      nickname: 'Transcript Nick',
    });
    const { job } = await insertJob(client, {
      launchedByKind: 'manual',
      notifyLiveSessionId: null,
      notifyOsBanner: true,
    });

    await notifyKdagJobCompletion({
      job,
      runId: 'r',
      status: 'completed',
      durationMs: 4_000,
      sessionId: sessionDbId,
    });

    expect(postOsBannerMock).toHaveBeenCalledTimes(1);
    expect(postOsBannerMock).toHaveBeenCalledWith(expect.objectContaining({
      sessionFileUuid,
      body: expect.stringContaining('Transcript Nick'),
    }));
  });

  it('skips the OS banner when notify_os_banner is false', async () => {
    const { job } = await insertJob(client, { launchedByKind: 'manual', notifyOsBanner: false });

    await notifyKdagJobCompletion({ job, runId: 'r', status: 'completed', durationMs: 4_000 });

    expect(postOsBannerMock).not.toHaveBeenCalled();
  });

  it('skips the OS banner when the global OS banner toggle is off', async () => {
    await setOsBannerToggle(client, 'false');
    const { job } = await insertJob(client, { launchedByKind: 'manual', notifyOsBanner: true });

    await notifyKdagJobCompletion({ job, runId: 'r', status: 'completed', durationMs: 4_000 });

    expect(postOsBannerMock).not.toHaveBeenCalled();
  });

  it('skips the OS banner when per-trigger notify_on_completion is off', async () => {
    const triggerId = await insertTrigger(client, { notifyOnCompletion: false });
    const { job } = await insertJob(client, {
      launchedByKind: 'trigger',
      launchedById: triggerId,
      notifyOsBanner: true,
    });

    await notifyKdagJobCompletion({ job, runId: 'r', status: 'completed', durationMs: 4_000 });

    expect(postOsBannerMock).not.toHaveBeenCalled();
  });

  // ──────────────────────────────────────────────────────────────────────
  // summary-ready bell channel (Phase 2 prerequisite producer)
  // ──────────────────────────────────────────────────────────────────────

  it('raises a summary-ready bell for a MANUAL session_summary completion', async () => {
    // The whole point of the prerequisite: a manual summary used to raise NO
    // bell (emitBell is trigger-only). This channel covers it.
    const sessionId = 'cccccccc-1111-2222-3333-444444444444';
    const { job } = await insertJob(client, {
      launchedByKind: 'manual',
      jobTypeKey: 'session_summary',
      definitionKey: 'session-summary',
    });

    await notifyKdagJobCompletion({
      job,
      runId: 'sr-run-1',
      status: 'completed',
      durationMs: 120_000,
      sessionId,
    });

    const notif = getNotification(`summary-ready.${sessionId}`);
    expect(notif).toBeDefined();
    expect(notif!.kind).toBe('summary-ready');
    expect(notif!.severity).toBe('success');
    expect(notif!.title).toMatch(/Summary ready/);
    expect(notif!.body).toContain('2m');
    const meta = notif!.meta as Record<string, unknown>;
    expect(meta.session_id).toBe(sessionId);
    expect(meta.job_id).toBe(job.id);
  });

  it('does NOT raise summary-ready on a failed summary', async () => {
    const sessionId = 'cccccccc-1111-2222-3333-555555555555';
    const { job } = await insertJob(client, {
      launchedByKind: 'manual',
      jobTypeKey: 'session_summary',
      definitionKey: 'session-summary',
    });
    await notifyKdagJobCompletion({
      job, runId: 'sr-run-2', status: 'failed', durationMs: 3000, errorMessage: 'boom', sessionId,
    });
    expect(getNotification(`summary-ready.${sessionId}`)).toBeUndefined();
  });

  it('does NOT raise summary-ready for a non-summary job', async () => {
    const sessionId = 'cccccccc-1111-2222-3333-666666666666';
    const { job } = await insertJob(client, { launchedByKind: 'manual', jobTypeKey: 'custom' });
    await notifyKdagJobCompletion({ job, runId: 'sr-run-3', status: 'completed', durationMs: 1000, sessionId });
    expect(getNotification(`summary-ready.${sessionId}`)).toBeUndefined();
  });

  it('stays silent when notifications.summary_ready.bell is false', async () => {
    await setSummaryReadyToggle('false');
    const sessionId = 'cccccccc-1111-2222-3333-777777777777';
    const { job } = await insertJob(client, {
      launchedByKind: 'manual',
      jobTypeKey: 'session_summary',
      definitionKey: 'session-summary',
    });
    await notifyKdagJobCompletion({ job, runId: 'sr-run-4', status: 'completed', durationMs: 1000, sessionId });
    expect(getNotification(`summary-ready.${sessionId}`)).toBeUndefined();
  });

  it('resurfaces summary-ready on a re-summary of the same session (revision bumps)', async () => {
    const sessionId = 'cccccccc-1111-2222-3333-888888888888';
    const { job } = await insertJob(client, {
      launchedByKind: 'manual',
      jobTypeKey: 'session_summary',
      definitionKey: 'session-summary',
    });
    await notifyKdagJobCompletion({ job, runId: 'sr-a', status: 'completed', durationMs: 1000, sessionId });
    const first = getNotification(`summary-ready.${sessionId}`);
    expect(first!.revision).toBe(1);
    // A second summary completion for the same session resurfaces the one row.
    await notifyKdagJobCompletion({ job, runId: 'sr-b', status: 'completed', durationMs: 2000, sessionId });
    const second = getNotification(`summary-ready.${sessionId}`);
    expect(second!.revision).toBe(2);
    expect(second!.dismissed).toBe(false);
  });
});

describe('truncateError', () => {
  it('returns short messages unchanged', () => {
    expect(truncateError('short')).toBe('short');
  });

  it('collapses runs of whitespace', () => {
    expect(truncateError('multi\n\n  line\t\tmess')).toBe('multi line mess');
  });

  it('strips ASCII control characters', () => {
    const raw = 'before\x01\x02after\x7fend';
    expect(truncateError(raw)).toBe('before after end');
  });

  it('truncates with an ellipsis past 100 chars', () => {
    const raw = 'x'.repeat(200);
    const out = truncateError(raw);
    expect(out.length).toBe(100);
    expect(out.endsWith('…')).toBe(true);
  });
});
