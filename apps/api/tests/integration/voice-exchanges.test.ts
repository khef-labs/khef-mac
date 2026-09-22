import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { randomUUID } from 'crypto';
import { TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import voiceRoutes from '../../src/routes/voice';
import { getRedis } from '../../src/services/redis';
import * as liveMessages from '../../src/services/live-messages';
import {
  createVoiceExchange,
  armVoiceExchange,
  claimVoiceExchange,
  peekVoiceReplies,
  ackVoiceReply,
  releaseExchange,
  buildMarker,
  touchVoiceInstance,
  listLiveVoiceInstances,
  enqueueDirectVoiceReply,
  VOICE_INSTANCE_LIVE_WINDOW_MS,
} from '../../src/services/voice-exchanges';

const SESSION_A = 'aaaa1111-bbbb-2222-cccc-333333333333';
const SESSION_B = 'bbbb2222-cccc-3333-dddd-444444444444';

function instanceId(): string {
  return randomUUID();
}

/**
 * Delivery is stubbed: these tests exercise the exchange state machine, not
 * iTerm/PTY plumbing. `delivered` gates whether the client may await a reply,
 * so both outcomes are simulated explicitly.
 */
function stubDelivery(delivered: boolean, error?: string) {
  return vi.spyOn(liveMessages, 'deliverLiveMessage').mockResolvedValue({
    message: {
      id: 'stub',
      from_session_id: 'khef:voice',
      to_session_id: 'stub',
      content: 'stub',
      created_at: new Date().toISOString(),
    },
    delivered,
    delivery_error: error,
  } as any);
}

async function flushVoiceKeys() {
  const redis = getRedis();
  for (const pattern of ['khef:voice:exchange:*', 'khef:voice:target:*', 'khef:voice:inbox:*', 'khef:voice:instances']) {
    const keys = await redis.keys(pattern);
    if (keys.length > 0) await redis.del(...keys);
  }
}

describe('Voice exchanges', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify();
    app.register(voiceRoutes, { prefix: '/api/voice' });
    await app.ready();
  });

  afterAll(async () => {
    await flushVoiceKeys();
    await app.close();
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
    await flushVoiceKeys();
  });

  it('delivers a marked prompt and reports the exchange', async () => {
    const spy = stubDelivery(true);
    const { exchange, delivered } = await createVoiceExchange({
      instanceId: instanceId(),
      targetSessionId: SESSION_A,
      content: 'what is the status',
    });

    expect(delivered).toBe(true);
    expect(exchange.status).toBe('created');
    expect(exchange.expires_at).toBeTruthy();

    const sentContent = spy.mock.calls[0][2] as string;
    expect(sentContent).toContain(buildMarker(exchange.id));
    expect(sentContent).toContain('what is the status');
  });

  // --- Race test 1: ordinary Stop between send and marked prompt does nothing
  it('ignores a Stop that arrives before the prompt is armed', async () => {
    stubDelivery(true);
    const inst = instanceId();
    await createVoiceExchange({ instanceId: inst, targetSessionId: SESSION_A, content: 'hello' });

    // The target was already mid-turn; this Stop belongs to unrelated work.
    const claimed = await claimVoiceExchange(SESSION_A, 'unrelated answer');
    expect(claimed).toBeNull();
    expect(await peekVoiceReplies(inst)).toHaveLength(0);
  });

  // --- Race test 2: marked prompt then Stop completes exactly once
  it('arms on the marker then claims exactly once', async () => {
    stubDelivery(true);
    const inst = instanceId();
    const { exchange } = await createVoiceExchange({
      instanceId: inst,
      targetSessionId: SESSION_A,
      content: 'hello',
    });

    const armed = await armVoiceExchange(exchange.id, SESSION_A);
    expect(armed?.status).toBe('armed');

    const reply = await claimVoiceExchange(SESSION_A, 'the answer');
    expect(reply?.content).toBe('the answer');
    expect(reply?.exchange_id).toBe(exchange.id);

    const replies = await peekVoiceReplies(inst);
    expect(replies).toHaveLength(1);
  });

  // --- Race test 3: duplicate Stop is ignored
  it('ignores a duplicate Stop', async () => {
    stubDelivery(true);
    const inst = instanceId();
    const { exchange } = await createVoiceExchange({
      instanceId: inst,
      targetSessionId: SESSION_A,
      content: 'hello',
    });
    await armVoiceExchange(exchange.id, SESSION_A);

    const first = await claimVoiceExchange(SESSION_A, 'answer one');
    const second = await claimVoiceExchange(SESSION_A, 'answer two');

    expect(first).not.toBeNull();
    expect(second).toBeNull();
    expect(await peekVoiceReplies(inst)).toHaveLength(1);
  });

  // Idempotency has two independent guards: the status CAS and the reservation
  // delete. The duplicate-Stop test above passes if EITHER holds, so it cannot
  // tell us the CAS works. This pins the CAS on its own by restoring the
  // reservation after a claim — the state a retried/duplicated Stop would see
  // if the reservation were ever rebuilt or the delete regressed.
  it('refuses a second claim on status alone, even if the reservation returns', async () => {
    stubDelivery(true);
    const inst = instanceId();
    const { exchange } = await createVoiceExchange({
      instanceId: inst,
      targetSessionId: SESSION_A,
      content: 'hello',
    });
    await armVoiceExchange(exchange.id, SESSION_A);
    await claimVoiceExchange(SESSION_A, 'first answer');

    await getRedis().set(`khef:voice:target:${SESSION_A}`, exchange.id);

    expect(await claimVoiceExchange(SESSION_A, 'second answer')).toBeNull();
    expect(await peekVoiceReplies(inst)).toHaveLength(1);
  });

  // --- Race test 4: expired exchange is ignored
  it('ignores an expired exchange', async () => {
    stubDelivery(true);
    const inst = instanceId();
    const { exchange } = await createVoiceExchange({
      instanceId: inst,
      targetSessionId: SESSION_A,
      content: 'hello',
    });
    await armVoiceExchange(exchange.id, SESSION_A);

    // Simulate expiry by dropping the record the way Redis TTL eventually would.
    await getRedis().del(`khef:voice:exchange:${exchange.id}`);

    const claimed = await claimVoiceExchange(SESSION_A, 'too late');
    expect(claimed).toBeNull();
    expect(await peekVoiceReplies(inst)).toHaveLength(0);
  });

  // --- Race test 5: two targets cannot cross-route
  it('does not cross-route between two targets', async () => {
    stubDelivery(true);
    const instA = instanceId();
    const instB = instanceId();

    const a = await createVoiceExchange({ instanceId: instA, targetSessionId: SESSION_A, content: 'to A' });
    const b = await createVoiceExchange({ instanceId: instB, targetSessionId: SESSION_B, content: 'to B' });

    await armVoiceExchange(a.exchange.id, SESSION_A);
    await armVoiceExchange(b.exchange.id, SESSION_B);

    await claimVoiceExchange(SESSION_A, 'answer from A');

    const repliesA = await peekVoiceReplies(instA);
    const repliesB = await peekVoiceReplies(instB);

    expect(repliesA).toHaveLength(1);
    expect(repliesA[0].content).toBe('answer from A');
    expect(repliesB).toHaveLength(0);
  });

  // A marker cannot arm an exchange belonging to a different session.
  it('refuses to arm when the session does not own the exchange', async () => {
    stubDelivery(true);
    const { exchange } = await createVoiceExchange({
      instanceId: instanceId(),
      targetSessionId: SESSION_A,
      content: 'hello',
    });

    expect(await armVoiceExchange(exchange.id, SESSION_B)).toBeNull();
  });

  // --- Race test 6: two replies to one inbox both survive; ACK-by-id removes only the spoken one
  it('preserves two replies in one inbox and acks only the named id', async () => {
    stubDelivery(true);
    const inst = instanceId();

    const a = await createVoiceExchange({ instanceId: inst, targetSessionId: SESSION_A, content: 'to A' });
    await armVoiceExchange(a.exchange.id, SESSION_A);
    const replyA = await claimVoiceExchange(SESSION_A, 'answer A');

    const b = await createVoiceExchange({ instanceId: inst, targetSessionId: SESSION_B, content: 'to B' });
    await armVoiceExchange(b.exchange.id, SESSION_B);
    const replyB = await claimVoiceExchange(SESSION_B, 'answer B');

    expect(await peekVoiceReplies(inst)).toHaveLength(2);

    expect(await ackVoiceReply(inst, replyA!.id)).toBe(true);

    const remaining = await peekVoiceReplies(inst);
    expect(remaining).toHaveLength(1);
    expect(remaining[0].id).toBe(replyB!.id);
  });

  // --- Race test 7: peek + concurrent enqueue + ACK removes only the spoken id
  it('acks the spoken reply even when another arrives between peek and ack', async () => {
    stubDelivery(true);
    const inst = instanceId();

    const a = await createVoiceExchange({ instanceId: inst, targetSessionId: SESSION_A, content: 'to A' });
    await armVoiceExchange(a.exchange.id, SESSION_A);
    const first = await claimVoiceExchange(SESSION_A, 'first answer');

    const peeked = await peekVoiceReplies(inst);
    expect(peeked).toHaveLength(1);

    // A second reply lands after the peek but before the ack.
    const b = await createVoiceExchange({ instanceId: inst, targetSessionId: SESSION_B, content: 'to B' });
    await armVoiceExchange(b.exchange.id, SESSION_B);
    const second = await claimVoiceExchange(SESSION_B, 'second answer');

    await ackVoiceReply(inst, first!.id);

    const remaining = await peekVoiceReplies(inst);
    expect(remaining).toHaveLength(1);
    expect(remaining[0].id).toBe(second!.id);
    expect(remaining[0].content).toBe('second answer');
  });

  // --- Race test 8: a delivery failure must not leave the target reserved
  it('releases the reservation when delivery fails', async () => {
    stubDelivery(false, 'no terminal');
    const result = await createVoiceExchange({
      instanceId: instanceId(),
      targetSessionId: SESSION_A,
      content: 'hello',
    });

    expect(result.delivered).toBe(false);
    expect(await getRedis().get(`khef:voice:target:${SESSION_A}`)).toBeNull();

    // The target is immediately usable again rather than locked for 15 minutes.
    stubDelivery(true);
    const retry = await createVoiceExchange({
      instanceId: instanceId(),
      targetSessionId: SESSION_A,
      content: 'retry',
    });
    expect(retry.delivered).toBe(true);
  });

  // --- Race test 9: one unresolved exchange per target, 409 before delivery
  it('returns 409 for a second unresolved exchange against the same target', async () => {
    stubDelivery(true);
    const inst = instanceId();
    await createVoiceExchange({ instanceId: inst, targetSessionId: SESSION_A, content: 'first' });

    const response = await app.inject({
      method: 'POST',
      url: '/api/voice/exchanges',
      payload: { instance_id: inst, target_session_id: SESSION_A, content: 'second' },
    });

    expect(response.statusCode).toBe(409);
    expect(JSON.parse(response.payload).error).toMatch(/unresolved voice exchange/);
  });

  // --- Race test 10: cancel releases the reservation and neutralizes a later Stop
  it('cancel releases the target and makes a later Stop a no-op', async () => {
    stubDelivery(true);
    const inst = instanceId();
    const { exchange } = await createVoiceExchange({
      instanceId: inst,
      targetSessionId: SESSION_A,
      content: 'hello',
    });
    await armVoiceExchange(exchange.id, SESSION_A);

    expect(await releaseExchange(exchange.id)).toBe(true);

    const claimed = await claimVoiceExchange(SESSION_A, 'late answer');
    expect(claimed).toBeNull();
    expect(await peekVoiceReplies(inst)).toHaveLength(0);
  });

  // --- Ordering: replies must play back in ARRIVAL order, oldest first.
  // An earlier version LPUSHed and LRANGEd 0..n, yielding newest-first — which
  // silently contradicted the agreed sequential playback.
  it('returns replies oldest-first', async () => {
    stubDelivery(true);
    const inst = instanceId();

    const a = await createVoiceExchange({ instanceId: inst, targetSessionId: SESSION_A, content: 'to A' });
    await armVoiceExchange(a.exchange.id, SESSION_A);
    await claimVoiceExchange(SESSION_A, 'first arrival');

    const b = await createVoiceExchange({ instanceId: inst, targetSessionId: SESSION_B, content: 'to B' });
    await armVoiceExchange(b.exchange.id, SESSION_B);
    await claimVoiceExchange(SESSION_B, 'second arrival');

    const replies = await peekVoiceReplies(inst);
    expect(replies.map((r) => r.content)).toEqual(['first arrival', 'second arrival']);
  });

  // Claim must be a single atomic step: the reply is enqueued in the same Lua
  // call that flips status. Previously the LPUSH happened afterwards from JS, so
  // a crash in between lost the answer with no way to recover it.
  it('enqueues the reply atomically with the status flip', async () => {
    stubDelivery(true);
    const inst = instanceId();
    const { exchange } = await createVoiceExchange({
      instanceId: inst,
      targetSessionId: SESSION_A,
      content: 'hello',
    });
    await armVoiceExchange(exchange.id, SESSION_A);
    await claimVoiceExchange(SESSION_A, 'the answer');

    // Both effects are observable together: nothing is left half-applied.
    const raw = await getRedis().get(`khef:voice:exchange:${exchange.id}`);
    expect(JSON.parse(raw!).status).toBe('claimed');
    expect(await peekVoiceReplies(inst)).toHaveLength(1);
  });

  it('refreshes expires_at when the exchange is claimed', async () => {
    stubDelivery(true);
    const { exchange } = await createVoiceExchange({
      instanceId: instanceId(),
      targetSessionId: SESSION_A,
      content: 'hello',
    });
    const armed = await armVoiceExchange(exchange.id, SESSION_A);
    await claimVoiceExchange(SESSION_A, 'the answer');

    const raw = await getRedis().get(`khef:voice:exchange:${exchange.id}`);
    const stored = JSON.parse(raw!);
    expect(stored.claimed_at).toBeTruthy();
    // Stale expires_at would misreport the record's lifetime to any reader.
    expect(new Date(stored.expires_at).getTime()).toBeGreaterThanOrEqual(
      new Date(armed!.expires_at).getTime(),
    );
  });

  // Cancel must not delete a SUCCESSOR's reservation. A GET-then-DEL pair let an
  // exchange created after the cancel be released by the older one.
  it('cancel does not release a successor reservation for the same target', async () => {
    stubDelivery(true);
    const first = await createVoiceExchange({
      instanceId: instanceId(),
      targetSessionId: SESSION_A,
      content: 'first',
    });

    // Simulate the old exchange lingering while a successor takes the target.
    await getRedis().del(`khef:voice:target:${SESSION_A}`);
    const second = await createVoiceExchange({
      instanceId: instanceId(),
      targetSessionId: SESSION_A,
      content: 'second',
    });

    await releaseExchange(first.exchange.id);

    // The successor still owns the target.
    expect(await getRedis().get(`khef:voice:target:${SESSION_A}`)).toBe(second.exchange.id);
  });

  it('refuses to arm when the reservation belongs to another exchange', async () => {
    stubDelivery(true);
    const { exchange } = await createVoiceExchange({
      instanceId: instanceId(),
      targetSessionId: SESSION_A,
      content: 'hello',
    });

    // A successor took the reservation; the stale exchange must not arm.
    await getRedis().set(`khef:voice:target:${SESSION_A}`, randomUUID());

    expect(await armVoiceExchange(exchange.id, SESSION_A)).toBeNull();
  });

  // Create must be atomic. Two separate commands (SET NX reservation, then SET
  // exchange) left a wedge: a failure between them locked the target for the
  // full TTL with no record, and releaseExchange could not clear it because it
  // reads that record first.
  it('creates the reservation and the exchange record together', async () => {
    stubDelivery(true);
    const { exchange } = await createVoiceExchange({
      instanceId: instanceId(),
      targetSessionId: SESSION_A,
      content: 'hello',
    });

    const redis = getRedis();
    const reservation = await redis.get(`khef:voice:target:${SESSION_A}`);
    const record = await redis.get(`khef:voice:exchange:${exchange.id}`);

    expect(reservation).toBe(exchange.id);
    expect(record).toBeTruthy();

    // Both have a TTL, so neither can outlive the other and strand the target.
    expect(await redis.ttl(`khef:voice:target:${SESSION_A}`)).toBeGreaterThan(0);
    expect(await redis.ttl(`khef:voice:exchange:${exchange.id}`)).toBeGreaterThan(0);
  });

  it('carries target_label from creation through to the reply', async () => {
    stubDelivery(true);
    const inst = instanceId();
    const { exchange } = await createVoiceExchange({
      instanceId: inst,
      targetSessionId: SESSION_A,
      content: 'hello',
      targetLabel: 'minna',
    });
    await armVoiceExchange(exchange.id, SESSION_A);

    // Stop never supplies a label, so it must come from the exchange record.
    const reply = await claimVoiceExchange(SESSION_A, 'the answer');
    expect(reply?.target_label).toBe('minna');
  });

  // Creation is the ONLY authority for the label. A completion payload that
  // tries to supply one must not override it — otherwise Stop becomes a second
  // authority for a field it cannot actually know.
  it('ignores a target_label supplied in the completion payload', async () => {
    stubDelivery(true);
    const inst = instanceId();
    const { exchange } = await createVoiceExchange({
      instanceId: inst,
      targetSessionId: SESSION_A,
      content: 'hello',
      targetLabel: 'creation-label',
    });
    await armVoiceExchange(exchange.id, SESSION_A);

    const response = await app.inject({
      method: 'POST',
      url: '/api/voice/exchanges/complete',
      payload: {
        session_id: SESSION_A,
        last_assistant_message: 'the answer',
        target_label: 'stop-supplied-label',
      },
    });

    const body = JSON.parse(response.payload);
    expect(body.claimed).toBe(true);
    expect(body.reply.target_label).toBe('creation-label');
  });

  // Retention contract: the transcript is durable, the Voice inbox is transient.
  it('keeps reply content only in the Voice inbox, and leaves nothing after ACK', async () => {
    stubDelivery(true);
    const inst = instanceId();
    const { exchange } = await createVoiceExchange({
      instanceId: inst,
      targetSessionId: SESSION_A,
      content: 'hello',
    });
    await armVoiceExchange(exchange.id, SESSION_A);
    const reply = await claimVoiceExchange(SESSION_A, 'SECRET-ANSWER-TEXT');

    const redis = getRedis();

    // The claimed exchange retains metadata but NOT the reply body.
    const record = await redis.get(`khef:voice:exchange:${exchange.id}`);
    expect(record).toContain('claimed');
    expect(record).not.toContain('SECRET-ANSWER-TEXT');

    // The content lives in the Voice inbox only.
    expect(await peekVoiceReplies(inst)).toHaveLength(1);

    await ackVoiceReply(inst, reply!.id);

    // ACK removes the payload outright — no tombstone, no second copy.
    expect(await peekVoiceReplies(inst)).toHaveLength(0);
    expect(await redis.llen(`khef:voice:inbox:${inst}`)).toBe(0);
    const strays = await redis.keys(`khef:voice:*${inst}*`);
    for (const key of strays) {
      expect(await redis.llen(key)).toBe(0);
    }
  });

  describe('direct replies and instance registry', () => {
    it('keeps an instance live at 44,999ms and expires it at 45,000ms', async () => {
      const inst = instanceId();
      const now = 2_000_000_000_000;
      await touchVoiceInstance(inst, now);

      expect(await listLiveVoiceInstances(now + VOICE_INSTANCE_LIVE_WINDOW_MS - 1)).toEqual([
        { id: inst, last_seen_at: new Date(now).toISOString() },
      ]);
      expect(await listLiveVoiceInstances(now + VOICE_INSTANCE_LIVE_WINDOW_MS)).toEqual([]);
    });

    it('enqueues a direct reply with no exchange and preserves raw content', async () => {
      const inst = instanceId();
      const content = '  **Read this** exactly.  ';
      await touchVoiceInstance(inst);

      const reply = await enqueueDirectVoiceReply({
        instanceId: inst,
        sourceSessionId: SESSION_A,
        sourceLabel: 'nonah',
        content,
      });

      expect(reply.exchange_id).toBeNull();
      expect(reply.target_label).toBe('nonah');
      expect(reply.content).toBe(content);
      expect(await peekVoiceReplies(inst)).toEqual([reply]);
    });

    it('rejects an expired target atomically without creating an inbox', async () => {
      const inst = instanceId();
      const now = 2_000_000_000_000;
      await touchVoiceInstance(inst, now - VOICE_INSTANCE_LIVE_WINDOW_MS);

      await expect(enqueueDirectVoiceReply({
        instanceId: inst,
        sourceSessionId: SESSION_A,
        sourceLabel: 'nonah',
        content: 'too late',
        now,
      })).rejects.toMatchObject({ statusCode: 404 });
      expect(await getRedis().exists(`khef:voice:inbox:${inst}`)).toBe(0);
    });

    it('does not satisfy or alter an outstanding exchange', async () => {
      stubDelivery(true);
      const inst = instanceId();
      await touchVoiceInstance(inst);
      const { exchange } = await createVoiceExchange({
        instanceId: inst,
        targetSessionId: SESSION_B,
        content: 'still waiting',
      });
      await armVoiceExchange(exchange.id, SESSION_B);
      const redis = getRedis();
      const beforeExchange = await redis.get(`khef:voice:exchange:${exchange.id}`);
      const beforeReservation = await redis.get(`khef:voice:target:${SESSION_B}`);

      await enqueueDirectVoiceReply({
        instanceId: inst,
        sourceSessionId: SESSION_A,
        sourceLabel: 'nonah',
        content: 'independent direct reply',
      });

      expect(await redis.get(`khef:voice:exchange:${exchange.id}`)).toBe(beforeExchange);
      expect(await redis.get(`khef:voice:target:${SESSION_B}`)).toBe(beforeReservation);
    });

    it('creates distinct replies for duplicate user commands', async () => {
      const inst = instanceId();
      await touchVoiceInstance(inst);
      const params = {
        instanceId: inst,
        sourceSessionId: SESSION_A,
        sourceLabel: 'nonah',
        content: 'say it again',
      };

      const first = await enqueueDirectVoiceReply(params);
      const second = await enqueueDirectVoiceReply(params);
      expect(first.id).not.toBe(second.id);
      expect(await peekVoiceReplies(inst)).toHaveLength(2);
    });

    it('accepts exactly 20,000 UTF-16 units and rejects whitespace or 20,001', async () => {
      const inst = instanceId();
      await touchVoiceInstance(inst);
      const base = { instanceId: inst, sourceSessionId: SESSION_A, sourceLabel: 'nonah' };
      const atLimit = await enqueueDirectVoiceReply({ ...base, content: 'x'.repeat(20_000) });
      expect(atLimit.content).toHaveLength(20_000);
      await expect(enqueueDirectVoiceReply({ ...base, content: '   ' }))
        .rejects.toMatchObject({ statusCode: 400 });
      await expect(enqueueDirectVoiceReply({ ...base, content: 'x'.repeat(20_001) }))
        .rejects.toMatchObject({ statusCode: 400 });
    });
  });

  describe('routes', () => {
    it('arms only on an exact marker', async () => {
      stubDelivery(true);
      const { exchange } = await createVoiceExchange({
        instanceId: instanceId(),
        targetSessionId: SESSION_A,
        content: 'hello',
      });

      const plain = await app.inject({
        method: 'POST',
        url: '/api/voice/exchanges/arm',
        payload: { session_id: SESSION_A, prompt: 'an ordinary prompt' },
      });
      expect(JSON.parse(plain.payload).armed).toBe(false);

      const marked = await app.inject({
        method: 'POST',
        url: '/api/voice/exchanges/arm',
        payload: { session_id: SESSION_A, prompt: `${buildMarker(exchange.id)} hello` },
      });
      expect(JSON.parse(marked.payload).armed).toBe(true);
    });

    it('completes with claimed:false for an ordinary turn', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/voice/exchanges/complete',
        payload: { session_id: SESSION_A, last_assistant_message: 'ordinary work' },
      });
      expect(response.statusCode).toBe(200);
      expect(JSON.parse(response.payload).claimed).toBe(false);
    });

    it('rejects a non-canonical reply id on ack', async () => {
      const response = await app.inject({
        method: 'DELETE',
        url: `/api/voice/replies/${instanceId()}/not-a-uuid`,
      });
      expect(response.statusCode).toBe(400);
    });

    it('rejects a non-canonical exchange id on cancel and status', async () => {
      const cancel = await app.inject({ method: 'DELETE', url: '/api/voice/exchanges/not-a-uuid' });
      expect(cancel.statusCode).toBe(400);
      const status = await app.inject({ method: 'GET', url: '/api/voice/exchanges/not-a-uuid' });
      expect(status.statusCode).toBe(400);
    });

    it('rejects a non-canonical instance id', async () => {
      const response = await app.inject({ method: 'GET', url: '/api/voice/replies/not-a-uuid' });
      expect(response.statusCode).toBe(400);
    });

    it('touches the instance lease on every valid inbox GET', async () => {
      const inst = instanceId();
      const response = await app.inject({ method: 'GET', url: `/api/voice/replies/${inst}` });
      expect(response.statusCode).toBe(200);
      const listed = await app.inject({ method: 'GET', url: '/api/voice/instances' });
      expect(JSON.parse(listed.payload).instances.map((item: { id: string }) => item.id)).toContain(inst);
    });

    it('rejects direct delivery from an unregistered source session', async () => {
      const inst = instanceId();
      await touchVoiceInstance(inst);
      const response = await app.inject({
        method: 'POST',
        url: `/api/voice/replies/${inst}`,
        payload: { content: 'hello', source_session_id: randomUUID() },
      });
      expect(response.statusCode).toBe(404);
      expect(JSON.parse(response.payload).error).toMatch(/source session is not registered/i);
    });

    it('validates direct content at the route before resolving the source', async () => {
      const inst = instanceId();
      await touchVoiceInstance(inst);
      const whitespace = await app.inject({
        method: 'POST',
        url: `/api/voice/replies/${inst}`,
        payload: { content: '   ', source_session_id: randomUUID() },
      });
      expect(whitespace.statusCode).toBe(400);

      const oversized = await app.inject({
        method: 'POST',
        url: `/api/voice/replies/${inst}`,
        payload: { content: 'x'.repeat(20_001), source_session_id: randomUUID() },
      });
      expect(oversized.statusCode).toBe(400);
    });

    it('acks via DELETE and 404s for an unknown reply', async () => {
      stubDelivery(true);
      const inst = instanceId();
      const { exchange } = await createVoiceExchange({
        instanceId: inst,
        targetSessionId: SESSION_A,
        content: 'hello',
      });
      await armVoiceExchange(exchange.id, SESSION_A);
      const reply = await claimVoiceExchange(SESSION_A, 'the answer');

      const ok = await app.inject({
        method: 'DELETE',
        url: `/api/voice/replies/${inst}/${reply!.id}`,
      });
      expect(ok.statusCode).toBe(204);

      const missing = await app.inject({
        method: 'DELETE',
        url: `/api/voice/replies/${inst}/${randomUUID()}`,
      });
      expect(missing.statusCode).toBe(404);
    });
  });
});
