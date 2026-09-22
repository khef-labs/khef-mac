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
         id, assistant_id, file_path, status, context_window_tokens,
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
      await client.query('DELETE FROM sessions WHERE id = ANY($1::varchar[])', [sessionFileUuids]);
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

  it('keeps the title stable while token counts drift within a tier', async () => {
    // The title is what raiseNotification diffs to decide whether to emit a
    // 'raised' delta, and the UI fires a desktop notification for anything
    // missing from its seen cache. A title carrying the live percentage meant
    // ordinary token growth re-notified an already-dismissed session.
    const { dbId, fileUuid } = await newSession('drift', 102000);
    const id = notificationId(fileUuid);

    await __runSessionContextWatcherTickForTest();
    const firstTitle = getNotification(id)?.title;
    expect(firstTitle).toBeTruthy();

    // Same tier (50%: 100k-149k of 200k), materially more tokens — enough to
    // move both the rounded percentage and the formatted token figure.
    await setContextTokens(dbId, 132000);
    await __runSessionContextWatcherTickForTest();

    expect(getNotification(id)?.title).toBe(firstTitle);
    // The moving figures are still reported, just not in the title.
    expect(getNotification(id)?.body).toContain('%');
  });

  it('does not re-raise a dismissed alert as tokens grow within the same tier', async () => {
    const { dbId, fileUuid } = await newSession('nagging', 102000);
    const id = notificationId(fileUuid);

    await __runSessionContextWatcherTickForTest();
    dismissNotification(id);
    const dismissedAt = getNotification(id)?.updated_at;
    const revision = getNotification(id)?.revision;

    // Several ticks with rising tokens, all inside the same tier — the exact
    // shape of a session parked between thresholds.
    for (const tokens of [112000, 124000, 136000, 148000]) {
      await setContextTokens(dbId, tokens);
      await __runSessionContextWatcherTickForTest();
    }

    const after = getNotification(id);
    expect(after?.dismissed).toBe(true);
    expect(after?.revision).toBe(revision);
    // Untouched: a re-raise would have refreshed updated_at.
    expect(after?.updated_at).toBe(dismissedAt);
    expect(listNotifications().some((n) => n.id === id)).toBe(false);
  });

  it('still surfaces a higher tier after a lower-tier dismissal', async () => {
    // The crossing guard must not suppress genuine escalation.
    const { dbId, fileUuid } = await newSession('escalating', 110000);
    const id = notificationId(fileUuid);

    await __runSessionContextWatcherTickForTest();
    expect(getNotification(id)?.severity).toBe('info');
    dismissNotification(id);

    await __runSessionContextWatcherTickForTest();
    expect(listNotifications().some((n) => n.id === id)).toBe(false);

    // Cross into the 75% tier.
    await setContextTokens(dbId, 160000);
    await __runSessionContextWatcherTickForTest();

    const escalated = getNotification(id);
    expect(escalated?.dismissed).toBe(false);
    expect(escalated?.severity).toBe('warning');
    expect(listNotifications().some((n) => n.id === id)).toBe(true);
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
