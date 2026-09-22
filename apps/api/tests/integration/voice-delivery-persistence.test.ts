import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { randomUUID } from 'crypto';
import { TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

// Isolate the generic live-message inbox so assertions cannot collide with
// anything else on the shared test Redis.
const TEST_PREFIX = `test-voice-persist:${Date.now()}:`;
const ORIGINAL_PREFIX = process.env.LIVE_MESSAGES_KEY_PREFIX;
process.env.LIVE_MESSAGES_KEY_PREFIX = TEST_PREFIX;

import { getRedis } from '../../src/services/redis';
import { deliverLiveMessage } from '../../src/services/live-messages';
import { createVoiceExchange } from '../../src/services/voice-exchanges';

/**
 * These tests do NOT mock deliverLiveMessage.
 *
 * The ghost-prompt bug lived in the real persistence decision
 * (`persist = !(isShort && delivered)`), so a mocked delivery cannot prove the
 * fix — it only exercises the caller. The targets here are unregistered session
 * ids with no terminal and no PTY, so delivery genuinely misses.
 */
describe('Voice delivery persistence', () => {
  const inboxKey = (sessionId: string) => `${TEST_PREFIX}${sessionId}`;

  beforeAll(async () => {
    // Touch Redis so the lazy client connects before assertions.
    await getRedis().ping();
  });

  afterAll(async () => {
    const redis = getRedis();
    const keys = await redis.keys(`${TEST_PREFIX}*`);
    if (keys.length > 0) await redis.del(...keys);
    for (const pattern of ['khef:voice:exchange:*', 'khef:voice:target:*', 'khef:voice:inbox:*']) {
      const k = await redis.keys(pattern);
      if (k.length > 0) await redis.del(...k);
    }
    if (ORIGINAL_PREFIX === undefined) delete process.env.LIVE_MESSAGES_KEY_PREFIX;
    else process.env.LIVE_MESSAGES_KEY_PREFIX = ORIGINAL_PREFIX;
  });

  beforeEach(async () => {
    const redis = getRedis();
    const keys = await redis.keys(`${TEST_PREFIX}*`);
    if (keys.length > 0) await redis.del(...keys);
  });

  it('persists an undelivered ordinary message (existing behavior preserved)', async () => {
    const target = `unreg-${randomUUID()}`;
    const result = await deliverLiveMessage('sender', target, 'an ordinary message');

    expect(result.delivered).toBe(false);
    // Every existing caller relies on this: a missed message stays readable.
    expect(await getRedis().llen(inboxKey(target))).toBe(1);
  });

  it('does not persist an undelivered message when persistOnFailure is false', async () => {
    const target = `unreg-${randomUUID()}`;
    const result = await deliverLiveMessage('sender', target, 'a voice prompt', {
      persistOnFailure: false,
    });

    expect(result.delivered).toBe(false);
    expect(await getRedis().llen(inboxKey(target))).toBe(0);
  });

  it('leaves no ghost prompt in the target inbox when a voice exchange fails to deliver', async () => {
    const target = `unreg-${randomUUID()}`;
    const result = await createVoiceExchange({
      instanceId: randomUUID(),
      targetSessionId: target,
      content: 'what is the status',
    });

    expect(result.delivered).toBe(false);

    // The marked prompt must never be readable later: the exchange is released
    // immediately, so an agent reading it would have no way to answer back.
    expect(await getRedis().llen(inboxKey(target))).toBe(0);

    // And the target is free for a retry rather than locked for the TTL.
    expect(await getRedis().get(`khef:voice:target:${target}`)).toBeNull();
  });
});
