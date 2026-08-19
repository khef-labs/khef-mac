import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { Client } from 'pg';
import crypto from 'node:crypto';
import { setupTestDb, TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import {
  __resetSessionContextWatcherStateForTest,
  __runSessionContextWatcherTickForTest,
} from '../../src/services/session-context-watcher';
import { clearNotification, dismissNotification, getNotification, listNotifications } from '../../src/services/notifications';

describe('session context watcher notifications', () => {
  let client: Client;
  let assistantId: string;
  const sessionFileUuids: string[] = [];

  function notificationId(sessionFileUuid: string): string {
    return `session.context.${sessionFileUuid}`;
  }

  async function newSession(label: string, contextTokens: number): Promise<{ dbId: string; fileUuid: string }> {
    const fileUuid = crypto.randomUUID();
    sessionFileUuids.push(fileUuid);
    const result = await client.query<{ id: string }>(
      `INSERT INTO sessions (
         session_id, assistant_id, file_path, status, context_window_tokens,
         model, nickname, last_seen_at, first_seen_at
       )
       VALUES ($1, $2, $3, 'active', $4, 'claude-sonnet-4-20250514', $5, NOW(), NOW())
       RETURNING id`,
      [fileUuid, assistantId, `/tmp/test-session-context-watcher-${label}-${fileUuid}.jsonl`, contextTokens, label]
    );
    return { dbId: result.rows[0].id, fileUuid };
  }

  async function setContextTokens(sessionDbId: string, contextTokens: number): Promise<void> {
    await client.query(
      `UPDATE sessions
       SET context_window_tokens = $2, updated_at = NOW()
       WHERE id = $1`,
      [sessionDbId, contextTokens]
    );
  }

  async function addCompaction(sessionDbId: string, chunkIndex: number, eventAt: string): Promise<string> {
    const row = await client.query<{ id: string }>(
      `INSERT INTO session_compactions (session_id, chunk_index, kind, content, event_at)
       VALUES ($1, $2, 'continuation', 'continued compaction marker', $3::timestamptz)
       RETURNING id`,
      [sessionDbId, chunkIndex, eventAt]
    );
    return row.rows[0].id;
  }

  beforeAll(async () => {
    await setupTestDb();
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    const assistant = await client.query<{ id: string }>("SELECT id FROM assistants WHERE handle = 'claude-code'");
    assistantId = assistant.rows[0].id;
  });

  afterAll(async () => {
    for (const sessionFileUuid of sessionFileUuids) {
      clearNotification(notificationId(sessionFileUuid));
    }
    if (sessionFileUuids.length > 0) {
      await client.query('DELETE FROM sessions WHERE session_id = ANY($1::varchar[])', [sessionFileUuids]);
    }
    await client.end();
  });

  beforeEach(async () => {
    __resetSessionContextWatcherStateForTest();
    for (const n of listNotifications({ includeDismissed: true })) {
      if (n.kind === 'session.context') clearNotification(n.id);
    }
  });

  it('keeps a same-tier dismissed context alert hidden on subsequent checks', async () => {
    const { fileUuid } = await newSession('dismissed', 160000);
    const id = notificationId(fileUuid);

    await __runSessionContextWatcherTickForTest();
    expect(getNotification(id)?.dismissed).toBe(false);

    dismissNotification(id);
    await __runSessionContextWatcherTickForTest();

    expect(getNotification(id)?.dismissed).toBe(true);
    expect(listNotifications().some((n) => n.id === id)).toBe(false);
  });

  it('clears and suppresses stale high-token context alerts after compaction until tokens drop', async () => {
    const { dbId, fileUuid } = await newSession('compacted', 160000);
    const id = notificationId(fileUuid);

    await __runSessionContextWatcherTickForTest();
    const initial = getNotification(id);
    expect(initial?.dismissed).toBe(false);
    expect(initial?.meta?.tokens).toBe(160000);

    await addCompaction(dbId, 1, '2099-01-01T00:00:00.000Z');

    await __runSessionContextWatcherTickForTest();
    expect(getNotification(id)).toBeUndefined();

    await __runSessionContextWatcherTickForTest();
    expect(getNotification(id)).toBeUndefined();

    const latestCompactionId = await addCompaction(dbId, 2, '2099-01-01T00:01:00.000Z');
    await __runSessionContextWatcherTickForTest();
    expect(getNotification(id)).toBeUndefined();

    await setContextTokens(dbId, 1000);
    await __runSessionContextWatcherTickForTest();
    expect(getNotification(id)).toBeUndefined();

    await setContextTokens(dbId, 160000);
    await __runSessionContextWatcherTickForTest();
    const reraised = getNotification(id);
    expect(reraised?.dismissed).toBe(false);
    expect(reraised?.meta?.tokens).toBe(160000);
    expect(reraised?.meta?.latest_compaction_id).toBe(latestCompactionId);
  });
});
