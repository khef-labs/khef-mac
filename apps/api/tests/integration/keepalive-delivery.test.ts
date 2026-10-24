import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFile, mkdtemp, rm, writeFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';
const mocks = vi.hoisted(() => ({ session: vi.fn(), terminal: vi.fn() }));
vi.mock('../../src/services/active-sessions', () => ({ getActiveSessionBySessionId: mocks.session }));
vi.mock('../../src/services/live-transcript-path', () => ({ resolveLiveTranscriptPath: async (s: any) => s.file_path }));
vi.mock('../../src/services/live-message-terminal', () => ({ deliverLiveNudge: mocks.terminal, UNCERTAIN_DELIVERY_RETRY_MS: 15000 }));
import { checkLiveMessages, deliverLiveMessage, flushQueuedLiveMessages, sendLiveMessage } from '../../src/services/live-messages';
import { keepaliveSkipReason } from '../../src/services/keepalive';
import { getRedis } from '../../src/services/redis';

const prefix = `test-keepalive:${randomUUID()}:`;
const original = process.env.LIVE_MESSAGES_KEY_PREFIX;
const id = 'keepalive-session';
const quiet = { enabled: false, start: '20:00', timezone: 'America/Chicago' };
const line = (r: object) => JSON.stringify(r) + '\n';
const at = (minutes: number) => new Date(Date.now() - minutes * 60000).toISOString();
const send = () => deliverLiveMessage('system:kdag-ping', id, 'ping', { senderLabel: 'kdag', keepaliveQuietHours: quiet });
const delivered = { delivered: true, queued: false, delivery_method: 'iterm' };

describe('freshness-aware keepalive delivery', () => {
  let dir: string;
  let path: string;
  async function clear() {
    const redis = getRedis();
    const keys = [...await redis.keys(`${prefix}*`), ...await redis.keys(`keepalive-clock:${prefix}*`)];
    if (keys.length) await redis.del(...keys);
  }
  beforeEach(async () => {
    process.env.LIVE_MESSAGES_KEY_PREFIX = prefix;
    await clear();
    dir = await mkdtemp(join(tmpdir(), 'keepalive-'));
    path = join(dir, 'session.jsonl');
    await writeFile(path, line({ type: 'user', timestamp: at(60), message: { content: 'old task' } }));
    mocks.session.mockReset().mockResolvedValue({ id, status: 'active', file_path: path });
    mocks.terminal.mockReset().mockImplementation(async (_id, _text, pending) => await pending() ? delivered : { delivered: false, queued: false });
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });
  afterAll(async () => {
    await clear();
    if (original === undefined) delete process.env.LIVE_MESSAGES_KEY_PREFIX;
    else process.env.LIVE_MESSAGES_KEY_PREFIX = original;
  });
  it('skips recently active sessions without persisting a ping', async () => {
    await appendFile(path, line({ type: 'user', timestamp: at(1), message: { content: 'just typed' } }));
    expect(await send()).toMatchObject({ delivered: false, queued: false, skipped: true, skip_reason: 'recent_activity' });
    expect(mocks.terminal).not.toHaveBeenCalled();
    expect(await checkLiveMessages(id, { peek: true })).toEqual([]);
  });
  it('delivers a due ping once and resets that session freshness clock', async () => {
    expect(await send()).toMatchObject({ delivered: true });
    expect(mocks.terminal.mock.calls[0][1]).toBe('Live message from kdag: ping');
    expect(await send()).toMatchObject({ delivered: false, skip_reason: 'recent_activity' });
    expect(mocks.terminal).toHaveBeenCalledTimes(1);
    expect(await checkLiveMessages(id, { peek: true })).toEqual([]);
  });
  it('skips busy or draft-blocked recipients instead of queuing a future interruption', async () => {
    mocks.terminal.mockResolvedValueOnce({ delivered: false, queued: true, delivery_error: 'draft present' });
    expect(await send()).toMatchObject({ delivered: false, queued: false, skip_reason: 'recipient_not_ready' });
    expect(await checkLiveMessages(id, { peek: true })).toEqual([]);
    expect(await send()).toMatchObject({ delivered: true });
  });
  it('cancels when conversation activity arrives during readiness checks', async () => {
    mocks.terminal.mockImplementationOnce(async (_id, _text, pending) => {
      await appendFile(path, line({ type: 'user', timestamp: at(0), message: { content: 'new task' } }));
      expect(await pending()).toBe(false);
      return { delivered: false, queued: false };
    });
    expect(await send()).toMatchObject({ delivered: false, queued: false, skip_reason: 'recent_activity' });
    expect(await checkLiveMessages(id, { peek: true })).toEqual([]);
  });
  it('serializes overlapping scheduled checks for the same session', async () => {
    let release!: () => void;
    let started!: () => void;
    const wait = new Promise<void>(r => { release = r; });
    const ready = new Promise<void>(r => { started = r; });
    mocks.terminal.mockImplementationOnce(async () => { started(); await wait; return delivered; });
    const first = send(); await ready;
    expect(await send()).toMatchObject({ delivered: false, skip_reason: 'delivery_in_progress' });
    release(); await first;
    expect(mocks.terminal).toHaveBeenCalledTimes(1);
  });
  it('does not retry uncertain writes at the next check', async () => {
    mocks.terminal.mockResolvedValueOnce({ delivered: false, queued: false, delivery_error: 'timeout after write' });
    expect(await send()).toMatchObject({ delivered: false, skip_reason: 'delivery_unconfirmed' });
    expect(await send()).toMatchObject({ skip_reason: 'recent_activity' });
    expect(mocks.terminal).toHaveBeenCalledTimes(1);
  });
  it('drops legacy queued pings while retaining ordinary messages', async () => {
    await sendLiveMessage('system:kdag-ping', id, 'ping', { deliveryState: 'queued' });
    await sendLiveMessage('sender', id, 'important', { deliveryState: 'queued' });
    await flushQueuedLiveMessages();
    const pending = await checkLiveMessages(id, { peek: true });
    expect(pending).toHaveLength(1);
    expect(pending[0].content).toBe('important');
    expect(mocks.terminal.mock.calls[0][1]).not.toContain('ping');
  });
  it('rechecks the evening cutoff and daily activation before delivery', async () => {
    expect(await keepaliveSkipReason(id, { ...quiet, enabled: true }, new Date('2026-10-22T02:00:00Z'))).toBe('daily_cutoff');
    await writeFile(path, line({ type: 'user', timestamp: '2026-10-20T12:00:00Z', message: { content: 'yesterday' } }));
    expect(await keepaliveSkipReason(id, { ...quiet, enabled: true }, new Date('2026-10-21T17:00:00Z'))).toBe('no_human_prompt_today');
  });
});
