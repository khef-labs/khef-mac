import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { setupTestDb, TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import liveMessageRoutes from '../../src/routes/live-messages';
import { deliverLiveMessage, sendLiveMessage, checkLiveMessages } from '../../src/services/live-messages';
import { getRedis } from '../../src/services/redis';

// File UUIDs used as inbox keys. The redeliver path looks up the session to
// find a terminal; with no terminal_session_id/pid these stay undelivered but
// still report found:true, which is what we assert.
const SESS_A = 'aaaa1111-bbbb-2222-cccc-333333333333';
const SESS_B = 'dddd4444-eeee-5555-ffff-666666666666';
const SESS_C = 'cccc5555-dddd-6666-eeee-777777777777';
const SENDER = '99999999-8888-7777-6666-555555555555';
const ORIGINAL_PREFIX = process.env.LIVE_MESSAGES_KEY_PREFIX;
const TEST_KEY_PREFIX = `test-livemsg:${Date.now()}-${Math.random().toString(36).slice(2)}:`;

function inboxKey(sessionId: string): string {
  return `${TEST_KEY_PREFIX}${sessionId}`;
}

function readKey(sessionId: string): string {
  return `${TEST_KEY_PREFIX}read:${sessionId}`;
}

async function registerSession(
  client: Client,
  fileUuid: string,
  nickname: string,
  opts?: { endedAt?: string | null; status?: 'active' | 'inactive' },
) {
  const a = await client.query<{ id: string }>(
    `SELECT id FROM assistants WHERE handle = 'claude-code' LIMIT 1`,
  );
  if (a.rowCount === 0) throw new Error('claude-code assistant missing');
  await client.query(
    `INSERT INTO sessions (id, assistant_id, file_path, status, nickname, last_seen_at, ended_at)
     VALUES ($1, $2, $3, $4, $5, NOW(), $6)
     ON CONFLICT (id) DO UPDATE
       SET status = EXCLUDED.status,
           nickname = EXCLUDED.nickname,
           last_seen_at = NOW(),
           ended_at = EXCLUDED.ended_at`,
    [fileUuid, a.rows[0].id, `/tmp/${fileUuid}.jsonl`, opts?.status ?? 'active', nickname, opts?.endedAt ?? null],
  );
}

async function createIdentity(client: Client, name: string, currentSessionUuid: string, memberSessionUuids: string[]) {
  const current = await client.query<{ id: string }>(
    `SELECT id FROM sessions WHERE id = $1`,
    [currentSessionUuid],
  );
  const identity = await client.query<{ id: string }>(
    `INSERT INTO session_identities (name, normalized_name, current_session_id)
     VALUES ($1, $1, $2)
     RETURNING id`,
    [name, current.rows[0].id],
  );
  for (const sessionUuid of memberSessionUuids) {
    await client.query(
      `INSERT INTO session_identity_members (identity_id, session_id)
       SELECT $1, id FROM sessions WHERE id = $2`,
      [identity.rows[0].id, sessionUuid],
    );
  }
}

async function clearRedis() {
  await getRedis().del(
    inboxKey(SESS_A),
    inboxKey(SESS_B),
    inboxKey(SESS_C),
    readKey(SESS_A),
    readKey(SESS_B),
    readKey(SESS_C),
  );
}

describe('Live message viewer endpoints', () => {
  let app: FastifyInstance;
  let client: Client;

  beforeAll(async () => {
    process.env.LIVE_MESSAGES_KEY_PREFIX = TEST_KEY_PREFIX;
    await setupTestDb();
    app = Fastify();
    app.register(liveMessageRoutes, { prefix: '/api/live-messages' });
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
  });

  afterAll(async () => {
    await clearRedis();
    await client.query(`DELETE FROM session_identities WHERE normalized_name IN ('hana')`);
    await client.query(`DELETE FROM sessions WHERE id = ANY($1::text[])`, [[SESS_A, SESS_B, SESS_C]]);
    if (ORIGINAL_PREFIX === undefined) {
      delete process.env.LIVE_MESSAGES_KEY_PREFIX;
    } else {
      process.env.LIVE_MESSAGES_KEY_PREFIX = ORIGINAL_PREFIX;
    }
    await client.end();
    await app.close();
  });

  beforeEach(async () => {
    await clearRedis();
    await client.query(`DELETE FROM session_identities WHERE normalized_name IN ('hana')`);
    await client.query(`DELETE FROM sessions WHERE id = ANY($1::text[])`, [[SESS_A, SESS_B, SESS_C]]);
  });

  it('GET /api/live-messages returns an empty overview when nothing is queued', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/live-messages' });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.inboxes).toEqual([]);
    expect(body.total_inboxes).toBe(0);
  });

  it('GET /api/live-messages lists pending inboxes enriched with nickname', async () => {
    await registerSession(client, SESS_A, 'alpha');
    await sendLiveMessage(SENDER, SESS_A, 'first');
    await sendLiveMessage(SENDER, SESS_A, 'second');

    const res = await app.inject({ method: 'GET', url: '/api/live-messages' });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);

    const inbox = body.inboxes.find((b: any) => b.to_session_id === SESS_A);
    expect(inbox).toBeTruthy();
    expect(inbox.count).toBe(2);
    expect(inbox.to_nickname).toBe('alpha');
    expect(inbox.messages).toHaveLength(2);
    expect(inbox.messages.map((m: any) => m.content)).toContain('first');
  });

  it('overview sorts most-queued inboxes first', async () => {
    await registerSession(client, SESS_A, 'alpha');
    await registerSession(client, SESS_B, 'beta');
    await sendLiveMessage(SENDER, SESS_A, 'one');
    await sendLiveMessage(SENDER, SESS_B, 'one');
    await sendLiveMessage(SENDER, SESS_B, 'two');

    const res = await app.inject({ method: 'GET', url: '/api/live-messages' });
    const body = JSON.parse(res.payload);
    const ids = body.inboxes.map((b: any) => b.to_session_id);
    // SESS_B has 2 messages, SESS_A has 1 — B must come first.
    expect(ids.indexOf(SESS_B)).toBeLessThan(ids.indexOf(SESS_A));
  });

  it('POST redeliver returns found:true for a queued message and does not duplicate it', async () => {
    await registerSession(client, SESS_A, 'alpha');
    const msg = await sendLiveMessage(SENDER, SESS_A, 'redeliver me');

    const res = await app.inject({
      method: 'POST',
      url: `/api/live-messages/${SESS_A}/messages/${msg.id}/redeliver`,
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.message.id).toBe(msg.id);
    // No terminal registered, so delivery is reported but not duplicated.
    const remaining = await getRedis().llen(inboxKey(SESS_A));
    expect(remaining).toBe(1);
  });

  it('force delivery retries only the selected inbox message', async () => {
    await registerSession(client, SESS_A, 'alpha');
    const selected = await sendLiveMessage(SENDER, SESS_A, 'force this one', { deliveryState: 'queued' });
    const other = await sendLiveMessage(SENDER, SESS_A, 'leave this queued', { deliveryState: 'queued' });

    const res = await app.inject({
      method: 'POST',
      url: `/api/live-messages/${SESS_A}/messages/${selected.id}/redeliver`,
      payload: { force: true },
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload).message.id).toBe(selected.id);
    const inbox = await checkLiveMessages(SESS_A, { peek: true });
    expect(inbox).toHaveLength(2);
    expect(inbox.find(m => m.id === selected.id)?.delivery_attempted_at).toBeTruthy();
    expect(inbox.find(m => m.id === other.id)?.delivery_attempted_at).toBeUndefined();
  });

  it('POST send routes a named identity to the active current holder only', async () => {
    await registerSession(client, SESS_A, 'hana~1');
    await registerSession(client, SESS_B, 'hana');
    await registerSession(client, SESS_C, 'hana');
    await createIdentity(client, 'hana', SESS_B, [SESS_A, SESS_B]);

    const res = await app.inject({
      method: 'POST',
      url: '/api/live-messages/hana',
      payload: { from_session_id: SENDER, content: 'identity hello' },
    });

    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.payload);
    expect(body.recipients).toBe(1);
    expect(body.deliveries.map((d: any) => d.to_session_id)).toEqual([SESS_B]);
    expect(await getRedis().llen(inboxKey(SESS_A))).toBe(0);
    expect(await getRedis().llen(inboxKey(SESS_B))).toBe(1);
    expect(await getRedis().llen(inboxKey(SESS_C))).toBe(0);
  });

  it('POST send rejects nickname and partial-UUID sender identities', async () => {
    await registerSession(client, SESS_A, 'alpha');

    for (const fromSessionId of ['sender-name', SENDER.slice(0, 12)]) {
      const res = await app.inject({
        method: 'POST',
        url: `/api/live-messages/${SESS_A}`,
        payload: { from_session_id: fromSessionId, content: 'must not send' },
      });

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.payload).error).toMatch(/full session UUID/);
    }

    expect(await getRedis().llen(inboxKey(SESS_A))).toBe(0);
  });

  it('POST send accepts Khef UI and Voice app senders', async () => {
    await registerSession(client, SESS_A, 'alpha');

    for (const fromSessionId of ['khef-ui', 'khef:voice']) {
      const res = await app.inject({
        method: 'POST',
        url: `/api/live-messages/${SESS_A}`,
        payload: { from_session_id: fromSessionId, from_nickname: 'Roger', content: 'hello' },
      });

      expect(res.statusCode).toBe(201);
      expect(JSON.parse(res.payload).messages[0].from_session_id).toBe(fromSessionId);
    }

    expect(await getRedis().llen(inboxKey(SESS_A))).toBe(2);
  });

  it('POST send reports inactive current holder instead of legacy nickname fallback', async () => {
    await registerSession(client, SESS_A, 'hana~1');
    await registerSession(client, SESS_B, 'hana', { status: 'inactive' });
    await registerSession(client, SESS_C, 'hana');
    await createIdentity(client, 'hana', SESS_B, [SESS_A, SESS_B]);

    const res = await app.inject({
      method: 'POST',
      url: '/api/live-messages/hana',
      payload: { from_session_id: SENDER, content: 'identity hello' },
    });

    expect(res.statusCode).toBe(404);
    const body = JSON.parse(res.payload);
    expect(body.inactive_session_id).toBe(SESS_B);
    expect(await getRedis().llen(inboxKey(SESS_C))).toBe(0);
  });

  it('POST send preserves legacy shared-nickname broadcast when no identity exists', async () => {
    await registerSession(client, SESS_A, 'shared');
    await registerSession(client, SESS_B, 'shared');

    const res = await app.inject({
      method: 'POST',
      url: '/api/live-messages/shared',
      payload: { from_session_id: SENDER, content: 'legacy hello' },
    });

    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.payload);
    expect(body.recipients).toBe(2);
    expect(body.deliveries.map((d: any) => d.to_session_id).sort()).toEqual([SESS_A, SESS_B].sort());
    expect(await getRedis().llen(inboxKey(SESS_A))).toBe(1);
    expect(await getRedis().llen(inboxKey(SESS_B))).toBe(1);
  });

  it('persists a short message without a redundant read hint', async () => {
    await registerSession(client, SESS_A, 'alpha');

    const result = await deliverLiveMessage(SENDER, SESS_A, 'hello from nickname', {
      fromNickname: 'catie',
    });

    expect(result.delivered).toBe(false);
    const raw = await getRedis().lrange(inboxKey(SESS_A), 0, -1);
    const stored = raw.map((s) => JSON.parse(s)).find((m: any) => m.id === result.message.id);
    expect(stored.from_label).toBe(`catie (${SENDER})`);
    expect(stored.nudge_text).toBe(`Live message from catie (${SENDER}): hello from nickname`);
  });

  it('shows short Khef UI messages in full and reserves the read hint for truncated messages', async () => {
    await registerSession(client, SESS_A, 'alpha');

    const short = await app.inject({
      method: 'POST',
      url: `/api/live-messages/${SESS_A}`,
      payload: { from_session_id: 'khef-ui', content: "what's the dev channel" },
    });
    expect(short.statusCode).toBe(201);
    expect(JSON.parse(short.payload).messages[0].nudge_text).toBe("what's the dev channel");

    await clearRedis();
    const long = await app.inject({
      method: 'POST',
      url: `/api/live-messages/${SESS_A}`,
      payload: { from_session_id: 'khef-ui', content: 'x'.repeat(501) },
    });
    expect(long.statusCode).toBe(201);
    expect(JSON.parse(long.payload).messages[0].nudge_text).toMatch(/^Message from khef-ui: x+… \(use check_live_messages to read\)$/);
  });

  it('DELETE dismiss removes a queued message without requiring sender ownership spoofing', async () => {
    await registerSession(client, SESS_A, 'alpha');
    const msg = await sendLiveMessage(SENDER, SESS_A, 'dismiss me');

    const res = await app.inject({
      method: 'DELETE',
      url: `/api/live-messages/${SESS_A}/messages/${msg.id}/dismiss`,
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.deleted).toBe(true);
    expect(await getRedis().llen(inboxKey(SESS_A))).toBe(0);
  });

  it('POST redeliver returns 404 for an unknown message id', async () => {
    await registerSession(client, SESS_A, 'alpha');
    await sendLiveMessage(SENDER, SESS_A, 'present');

    const res = await app.inject({
      method: 'POST',
      url: `/api/live-messages/${SESS_A}/messages/does-not-exist/redeliver`,
    });
    expect(res.statusCode).toBe(404);
  });

  it('destructive check writes a read tombstone with read_at', async () => {
    await registerSession(client, SESS_A, 'alpha');
    await sendLiveMessage(SENDER, SESS_A, 'read me');

    const msgs = await checkLiveMessages(SESS_A); // destructive
    expect(msgs).toHaveLength(1);
    expect(await getRedis().llen(inboxKey(SESS_A))).toBe(0);

    const tombstones = await getRedis().lrange(readKey(SESS_A), 0, -1);
    expect(tombstones).toHaveLength(1);
    const t = JSON.parse(tombstones[0]);
    expect(t.content).toBe('read me');
    expect(typeof t.read_at).toBe('string');
  });

  it('peek does NOT write a read tombstone', async () => {
    await registerSession(client, SESS_A, 'alpha');
    await sendLiveMessage(SENDER, SESS_A, 'just peeking');

    await checkLiveMessages(SESS_A, { peek: true });
    expect(await getRedis().llen(inboxKey(SESS_A))).toBe(1); // still pending
    expect(await getRedis().llen(readKey(SESS_A))).toBe(0); // no tombstone
  });

  it('writes read tombstones newest-first, matching the pending order', async () => {
    await registerSession(client, SESS_A, 'alpha');
    await sendLiveMessage(SENDER, SESS_A, 'first sent');
    await sendLiveMessage(SENDER, SESS_A, 'second sent'); // newest

    await checkLiveMessages(SESS_A); // drains both, writes tombstones

    const raw = await getRedis().lrange(readKey(SESS_A), 0, -1);
    const contents = raw.map((s) => JSON.parse(s).content);
    // Head of the list is newest, matching how pending messages render.
    expect(contents).toEqual(['second sent', 'first sent']);
  });

  it('overview returns read tombstones in a separate read[] array', async () => {
    await registerSession(client, SESS_A, 'alpha');
    await sendLiveMessage(SENDER, SESS_A, 'pending one');
    await sendLiveMessage(SENDER, SESS_A, 'to be read');
    // Drain one read; one stays pending. checkLiveMessages clears ALL, so
    // re-queue a pending message after the destructive read.
    await checkLiveMessages(SESS_A); // tombstones both
    await sendLiveMessage(SENDER, SESS_A, 'fresh pending');

    const res = await app.inject({ method: 'GET', url: '/api/live-messages' });
    const body = JSON.parse(res.payload);
    const inbox = body.inboxes.find((b: any) => b.to_session_id === SESS_A);
    expect(inbox).toBeTruthy();
    expect(inbox.count).toBe(1); // the fresh pending one
    expect(inbox.messages.map((m: any) => m.content)).toContain('fresh pending');
    expect(inbox.read).toHaveLength(2); // both drained messages
    expect(inbox.read.every((m: any) => typeof m.read_at === 'string')).toBe(true);
  });

  it('reports to_active:true for an active session even with a stale ended_at (resumed session)', async () => {
    // A session that ended then resumed keeps a non-null ended_at while
    // heartbeating again. The active-sessions scanner treats status='active'
    // as live, so the viewer must too — gating on ended_at gives a false inactive.
    await registerSession(client, SESS_A, 'resumed', { endedAt: new Date(Date.now() - 60_000).toISOString() });
    await sendLiveMessage(SENDER, SESS_A, 'to a resumed session');

    const res = await app.inject({ method: 'GET', url: '/api/live-messages' });
    const body = JSON.parse(res.payload);
    const inbox = body.inboxes.find((b: any) => b.to_session_id === SESS_A);
    expect(inbox).toBeTruthy();
    expect(inbox.to_active).toBe(true);
  });

  it('an inbox with only read tombstones still surfaces in the overview', async () => {
    await registerSession(client, SESS_A, 'alpha');
    await sendLiveMessage(SENDER, SESS_A, 'will be read');
    await checkLiveMessages(SESS_A); // inbox now empty, only tombstone remains

    const res = await app.inject({ method: 'GET', url: '/api/live-messages' });
    const body = JSON.parse(res.payload);
    const inbox = body.inboxes.find((b: any) => b.to_session_id === SESS_A);
    expect(inbox).toBeTruthy();
    expect(inbox.count).toBe(0);
    expect(inbox.read).toHaveLength(1);
  });
});
