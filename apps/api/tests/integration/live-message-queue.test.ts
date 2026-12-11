import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
const terminal = vi.hoisted(() => vi.fn());
vi.mock('../../src/services/live-message-terminal', () => ({ deliverLiveNudge: terminal, UNCERTAIN_DELIVERY_RETRY_MS: 15000 }));
import { getRedis } from '../../src/services/redis';
import { checkLiveMessages, clearLiveMessages, deleteLiveMessage, deliverLiveMessage, dismissLiveMessage, flushQueuedLiveMessages, redeliverLiveMessage, sendLiveMessage, startLiveMessageWorker, stopLiveMessageWorker } from '../../src/services/live-messages';

const prefix = `test-live-queue:${randomUUID()}:`;
const original = process.env.LIVE_MESSAGES_KEY_PREFIX;
const recipient = 'queue-recipient';
const queued = { delivered: false, queued: true, delivery_error: 'Waiting for clear prompt.' };
const delivered = { delivered: true, queued: false, delivery_method: 'iterm' };
const inbox = () => checkLiveMessages(recipient, { peek: true });
describe('persistent live-message delivery queue', () => {
  beforeEach(async () => {
    process.env.LIVE_MESSAGES_KEY_PREFIX = prefix;
    await clearLiveMessages(recipient);
    terminal.mockReset().mockResolvedValue(queued);
  });
  afterAll(async () => {
    const keys = await getRedis().keys(`${prefix}*`);
    if (keys.length) await getRedis().del(...keys);
    if (original === undefined) delete process.env.LIVE_MESSAGES_KEY_PREFIX;
    else process.env.LIVE_MESSAGES_KEY_PREFIX = original;
  });
  it('persists first and automatically retries when the prompt clears', async () => {
    terminal.mockImplementationOnce(async () => { expect((await inbox())[0].delivery_state).toBe('sending'); return queued; });
    const first = await deliverLiveMessage('sender', recipient, 'hello');
    expect(first).toMatchObject({ delivered: false, queued: true });
    expect((await inbox())[0].delivery_state).toBe('queued');
    terminal.mockResolvedValue(delivered);
    await flushQueuedLiveMessages();
    expect((await inbox())[0]).toMatchObject({ content: 'hello', delivery_state: 'notified' });
    await flushQueuedLiveMessages();
    expect(terminal).toHaveBeenCalledTimes(2);
    expect(await checkLiveMessages(recipient)).toHaveLength(1);
    expect(await inbox()).toHaveLength(0);
  });
    it('shows a short reply in full without asking the recipient to read it again', async () => {
      terminal.mockResolvedValue(delivered);
      await deliverLiveMessage('sender', recipient, 'hello', { fromNickname: 'roger' });
      expect(terminal.mock.calls[0][1]).toBe('Live message from roger (sender): hello');
    });
    it('keeps the read hint for a truncated long message', async () => {
      terminal.mockResolvedValue(delivered);
      await deliverLiveMessage('sender', recipient, 'x'.repeat(501), { fromNickname: 'roger' });
      expect(terminal.mock.calls[0][1]).toMatch(/^Message from roger \(sender\): x+… \(use check_live_messages to read\)$/);
    });
    it('removes the stale read hint when a previously queued short reply is retried', async () => {
      await deliverLiveMessage('sender', recipient, 'hello', { fromNickname: 'roger' });
      const pending = (await inbox())[0];
      await getRedis().lset(`${prefix}${recipient}`, 0, JSON.stringify({
        ...pending, nudge_text: `${pending.nudge_text} (use check_live_messages to read)`,
      }));
      terminal.mockClear().mockResolvedValue(delivered);
      await flushQueuedLiveMessages();
      expect(terminal.mock.calls[0][1]).toBe('Live message from roger (sender): hello');
    });
  it('batches messages waiting for the same recipient into one nudge', async () => {
    await deliverLiveMessage('one', recipient, 'one');
    await deliverLiveMessage('two', recipient, 'two');
    terminal.mockClear().mockResolvedValue(delivered);
    await flushQueuedLiveMessages();
    expect(terminal).toHaveBeenCalledTimes(1);
    expect(terminal.mock.calls[0][1]).toContain('2 live messages');
    expect((await inbox()).every(m => m.delivery_state === 'notified')).toBe(true);
  });
  it('retries another recipient even when one terminal fails', async () => {
    const broken = 'broken-terminal';
    await sendLiveMessage('sender', broken, 'first', { deliveryState: 'queued' });
    await sendLiveMessage('sender', recipient, 'second', { deliveryState: 'queued' });
    terminal.mockImplementation(async (sessionId: string) => {
      if (sessionId === broken) throw new Error('terminal unavailable');
      return delivered;
    });
    await flushQueuedLiveMessages();
    expect((await inbox())[0].delivery_state).toBe('notified');
    expect((await checkLiveMessages(broken, { peek: true }))[0].delivery_state).toBe('sending');
  });
  it.each(['read', 'recall', 'dismiss', 'clear'])('never replays a queued message after %s', async action => {
    const { message } = await deliverLiveMessage('sender', recipient, 'gone');
    if (action === 'read') await checkLiveMessages(recipient);
    if (action === 'recall') expect((await deleteLiveMessage(recipient, message.id, 'sender')).deleted).toBe(true);
    if (action === 'dismiss') await dismissLiveMessage(recipient, message.id);
    if (action === 'clear') await clearLiveMessages(recipient);
    terminal.mockClear().mockResolvedValue(delivered);
    await flushQueuedLiveMessages();
    expect(terminal).not.toHaveBeenCalled();
    expect(await inbox()).toHaveLength(0);
  });
  it('does not resurrect a message read while terminal checks are pending', async () => {
    terminal.mockImplementationOnce(async (_sid, _text, pending) => {
      await checkLiveMessages(recipient);
      expect(await pending()).toBe(false);
      return { delivered: false, queued: false };
    });
    await deliverLiveMessage('sender', recipient, 'gone');
    expect(await inbox()).toHaveLength(0);
  });
  it('automatically retries uncertain writes after a delay without losing the inbox message', async () => {
    terminal.mockResolvedValue({ delivered: false, queued: false, delivery_error: 'timeout after write' });
    const { message } = await deliverLiveMessage('sender', recipient, 'hello');
    expect((await inbox())[0].delivery_state).toBe('queued');
    expect(Date.parse((await inbox())[0].retry_at!)).toBeGreaterThan(Date.now());
    await flushQueuedLiveMessages();
    expect(terminal).toHaveBeenCalledTimes(1);
    terminal.mockResolvedValue(delivered);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16_000);
    try { await flushQueuedLiveMessages(); } finally { clock.mockRestore(); }
    expect((await inbox())[0].delivery_state).toBe('notified');
    expect((await inbox())[0].id).toBe(message.id);
    expect(terminal).toHaveBeenCalledTimes(2);
  });
  it('serializes concurrent sends and manual redelivery for one recipient', async () => {
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    terminal.mockImplementationOnce(async () => { started(); await wait; return delivered; });
    const first = deliverLiveMessage('sender', recipient, 'first');
    await ready;
    const pending = (await inbox())[0];
    expect(await redeliverLiveMessage(recipient, pending.id)).toMatchObject({ delivered: false, queued: false });
    expect(await deliverLiveMessage('sender', recipient, 'second')).toMatchObject({ delivered: false, queued: true });
    release();
    await first;
    expect(terminal).toHaveBeenCalledTimes(1);
    terminal.mockResolvedValue(delivered);
    await flushQueuedLiveMessages();
    expect(terminal).toHaveBeenCalledTimes(2);
  });
  it('starts and stops the automatic retry worker', async () => {
    await deliverLiveMessage('sender', recipient, 'waiting');
    terminal.mockClear().mockResolvedValue(delivered);
    try {
      startLiveMessageWorker();
      await vi.waitFor(async () => expect((await inbox())[0].delivery_state).toBe('notified'));
    } finally { await stopLiveMessageWorker(); }
    expect(terminal).toHaveBeenCalledTimes(1);
  });

  it('renews the delivery lease while a slow send is still running', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let release!: () => void;
    let started!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const ready = new Promise<void>(resolve => { started = resolve; });
    terminal.mockImplementationOnce(async () => { started(); await waiting; return delivered; });
    const first = deliverLiveMessage('sender', recipient, 'slow send');
    try {
      await ready;
      const key = `live-delivery-lock:${prefix}${recipient}`;
      await getRedis().pexpire(key, 5000);
      await vi.advanceTimersByTimeAsync(10_000);
      await vi.waitFor(async () => expect(await getRedis().pttl(key)).toBeGreaterThan(20_000));
      await flushQueuedLiveMessages();
      expect(terminal).toHaveBeenCalledTimes(1);
    } finally {
      release();
      await first;
      vi.useRealTimers();
    }
    expect(await getRedis().exists(`live-delivery-lock:${prefix}${recipient}`)).toBe(0);
  });

  it('does not reclaim a send just because the original 30-second lease duration elapsed', async () => {
    await deliverLiveMessage('sender', recipient, 'still sending');
    const pending = (await inbox())[0];
    await getRedis().lset(`${prefix}${recipient}`, 0, JSON.stringify({ ...pending, delivery_state: 'sending', delivery_attempted_at: new Date(Date.now() - 31_000).toISOString() }));
    terminal.mockClear().mockResolvedValue(delivered);
    await flushQueuedLiveMessages();
    expect(terminal).not.toHaveBeenCalled();
    expect((await inbox())[0].delivery_state).toBe('sending');
  });

  it('does not let an obsolete delivery attempt write or replace a newer attempt state', async () => {
    terminal.mockImplementationOnce(async (_sid, _text, pending) => {
      const original = (await inbox())[0];
      await getRedis().lset(`${prefix}${recipient}`, 0, JSON.stringify({ ...original, delivery_attempt_id: 'newer-attempt' }));
      expect(await pending()).toBe(false);
      return { delivered: false, queued: false };
    });
    await deliverLiveMessage('sender', recipient, 'obsolete attempt');
    expect((await inbox())[0]).toMatchObject({ delivery_state: 'sending', delivery_attempt_id: 'newer-attempt' });
  });

  it.each(['queued', 'failed', 'sending'])('removes expired %s entries instead of polling them forever', async state => {
    await deliverLiveMessage('sender', recipient, 'expired');
    const pending = (await inbox())[0];
    await getRedis().lset(`${prefix}${recipient}`, 0, JSON.stringify({ ...pending, delivery_state: state, created_at: new Date(Date.now() - 86400_001).toISOString() }));
    terminal.mockClear();
    await flushQueuedLiveMessages();
    expect(terminal).not.toHaveBeenCalled();
    expect(await inbox()).toHaveLength(0);
  });
  it('automatically recovers a stale send left by an earlier process', async () => {
    const { message } = await deliverLiveMessage('sender', recipient, 'waiting');
    const key = `${prefix}${recipient}`;
    const pending = (await inbox())[0];
    await getRedis().lset(key, 0, JSON.stringify({ ...pending, delivery_state: 'sending', delivery_attempted_at: new Date(Date.now() - 61_000).toISOString() }));
    terminal.mockClear().mockResolvedValue(delivered);
    await flushQueuedLiveMessages();
    expect(terminal).toHaveBeenCalledTimes(1);
    expect((await inbox())[0]).toMatchObject({ id: message.id, delivery_state: 'notified' });
  });

  it('automatically recovers legacy failed sends', async () => {
    await deliverLiveMessage('sender', recipient, 'old failure');
    const pending = (await inbox())[0];
    await getRedis().lset(`${prefix}${recipient}`, 0, JSON.stringify({ ...pending, delivery_state: 'failed' }));
    terminal.mockClear().mockResolvedValue(delivered);
    await flushQueuedLiveMessages();
    expect(terminal).toHaveBeenCalledTimes(1);
    expect((await inbox())[0].delivery_state).toBe('notified');
  });

  it('never replays an uncertain message after it was read during the retry delay', async () => {
    terminal.mockResolvedValueOnce({ delivered: false, queued: false, delivery_error: 'timeout' });
    await deliverLiveMessage('sender', recipient, 'already read');
    await checkLiveMessages(recipient);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16_000);
    try { await flushQueuedLiveMessages(); } finally { clock.mockRestore(); }
    expect(terminal).toHaveBeenCalledTimes(1);
    expect(await inbox()).toHaveLength(0);
  });
  it('does not queue missed voice prompts', async () => {
    expect(await deliverLiveMessage('voice', recipient, 'prompt', { persistOnFailure: false })).toMatchObject({ delivered: false, queued: false });
    expect(await inbox()).toHaveLength(0);
    terminal.mockClear();
    await flushQueuedLiveMessages();
    expect(terminal).not.toHaveBeenCalled();
  });
});
