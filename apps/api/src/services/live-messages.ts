import { getRedis } from './redis';
import { deliverLiveNudge, UNCERTAIN_DELIVERY_RETRY_MS, type LiveTerminalDelivery } from './live-message-terminal';
import { logger } from '../lib/logger';
import { isKeepalive, keepaliveSkipReason, markKeepaliveAttempt } from './keepalive';
import type { PingQuietHours } from './keepalive-policy';

const NUDGE_SHORT_THRESHOLD = 500;
const NUDGE_PREVIEW_LEN = 140;

export interface LiveMessage {
  id: string;
  from_session_id: string;
  /** Human-readable sender label used for terminal nudges, when known. */
  from_label?: string;
  to_session_id: string;
  content: string;
  created_at: string;
  /** Exact terminal nudge text produced on first delivery, for faithful redelivery. */
  nudge_text?: string;
  /** Set on read tombstones: when the recipient drained this message. */
  read_at?: string;
  delivery_state?: 'queued' | 'sending' | 'notified' | 'failed';
  delivery_error?: string;
  retry_at?: string;
  delivery_attempted_at?: string;
  delivery_attempt_id?: string;
}

export interface LiveDeliveryResult {
  message: LiveMessage;
  delivered: boolean;
  queued?: boolean;
  skipped?: boolean;
  skip_reason?: string;
  delivery_method?: 'iterm' | 'daemon-pty';
  delivery_error?: string;
}

const DEFAULT_KEY_PREFIX = 'livemsg:';
const TTL_SECONDS = 86400; // 24 hours
const DELIVERY_LEASE_MS = 30_000;
const STALE_SEND_MS = DELIVERY_LEASE_MS * 2;
// Short-lived "✓ read" tombstones so the viewer can show a delivered-and-read
// confirmation for a moment instead of the message silently vanishing the
// instant the recipient's check_live_messages drains the inbox.
const READ_TTL_SECONDS = 1800; // 30 minutes

function keyPrefix(): string {
  return process.env.LIVE_MESSAGES_KEY_PREFIX || DEFAULT_KEY_PREFIX;
}

function inboxKey(sessionId: string): string {
  return `${keyPrefix()}${sessionId}`;
}

// Tombstone key lives under a `read:` sub-namespace of the same prefix, so it
// honors the test-injectable prefix and is easy to tell apart from inbox keys.
function readKey(sessionId: string): string {
  return `${keyPrefix()}read:${sessionId}`;
}

function generateId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export async function sendLiveMessage(
  fromSessionId: string,
  toSessionId: string,
  content: string,
  opts?: { persist?: boolean; fromLabel?: string; nudgeText?: string; deliveryState?: LiveMessage['delivery_state'] }
): Promise<LiveMessage> {
  const msg: LiveMessage = {
    id: generateId(),
    ...(opts?.deliveryState ? { delivery_state: opts.deliveryState } : {}),
    from_session_id: fromSessionId,
    ...(opts?.fromLabel ? { from_label: opts.fromLabel } : {}),
    to_session_id: toSessionId,
    content,
    created_at: new Date().toISOString(),
    ...(opts?.nudgeText ? { nudge_text: opts.nudgeText } : {}),
  };

  if (opts?.persist !== false) {
    const redis = getRedis();
    const key = inboxKey(toSessionId);
    await redis.lpush(key, JSON.stringify(msg));
    await redis.expire(key, TTL_SECONDS);
  }

  return msg;
}

/** Persist ordinary messages before attempting a guarded terminal notification. */
export async function deliverLiveMessage(
  fromSessionId: string, toSessionId: string, content: string,
  opts?: { fromNickname?: string; senderLabel?: string; persistOnFailure?: boolean; keepaliveQuietHours?: PingQuietHours },
): Promise<LiveDeliveryResult> {
  const sender = opts?.senderLabel ?? (opts?.fromNickname ? `${opts.fromNickname} (${fromSessionId})` : fromSessionId);
  const nudge = buildNudge(content, sender, { prefixShort: !!(opts?.fromNickname || opts?.senderLabel) });
  if (isKeepalive({ from_session_id: fromSessionId, content })) {
    const message = await sendLiveMessage(fromSessionId, toSessionId, content, { persist: false, fromLabel: sender, nudgeText: nudge });
    const result = await withDeliveryLease(toSessionId, async () => {
      let reason = await keepaliveSkipReason(toSessionId, opts?.keepaliveQuietHours);
      if (reason) return { message, delivered: false, queued: false, skipped: true, skip_reason: reason };
      const delivery = await deliverLiveNudge(toSessionId, nudge, async () => {
        reason = await keepaliveSkipReason(toSessionId, opts?.keepaliveQuietHours);
        return !reason;
      });
      // Record accepted or uncertain writes, preventing automatic duplicate pings.
      if (delivery.delivered || !delivery.queued && delivery.delivery_error) await markKeepaliveAttempt(toSessionId);
      return { message, ...delivery, queued: false, skipped: !delivery.delivered,
        skip_reason: reason ?? (delivery.queued ? 'recipient_not_ready' : delivery.delivered ? undefined : 'delivery_unconfirmed') };
    });
    return result ?? { message, delivered: false, queued: false, skipped: true, skip_reason: 'delivery_in_progress' };
  }
  if (opts?.persistOnFailure === false) {
    // Voice exchanges have no reply path after a missed send. Never queue them.
    const result = await withDeliveryLease(toSessionId, () => deliverLiveNudge(toSessionId, nudge));
    const delivery = result ?? { delivered: false, queued: false, delivery_error: 'Recipient delivery is busy.' };
    const message = await sendLiveMessage(fromSessionId, toSessionId, content, {
      persist: delivery.delivered && content.replace(/\s+/g, ' ').trim().length > NUDGE_SHORT_THRESHOLD,
      fromLabel: sender, nudgeText: nudge,
    });
    return { message, ...delivery, queued: false };
  }
  const message = await sendLiveMessage(fromSessionId, toSessionId, content, {
    fromLabel: sender, nudgeText: nudge, deliveryState: 'queued',
  });
  const result = await flushLiveMessageSession(toSessionId);
  const current = (await checkLiveMessages(toSessionId, { peek: true, limit: 10000 })).find(m => m.id === message.id);
  return { message: current ?? message, ...result, delivered: result.delivered && result.ids.includes(message.id), queued: current?.delivery_state === 'queued' };
}

export async function checkLiveMessages(sessionId: string, opts?: { limit?: number; peek?: boolean }): Promise<LiveMessage[]> {
  const redis = getRedis();
  const limit = Math.max(1, opts?.limit ?? 50);
  if (opts?.peek) return (await redis.lrange(inboxKey(sessionId), 0, limit - 1)).map(s => JSON.parse(s));
  // Reading, draining, and tombstones are atomic with concurrent sends and edits.
  const raw = await redis.eval(`
    local rows = redis.call('LRANGE', KEYS[1], 0, tonumber(ARGV[1])-1)
    redis.call('LTRIM', KEYS[1], #rows, -1)
    for i = #rows, 1, -1 do
      local msg = cjson.decode(rows[i]); msg.read_at = ARGV[2]
      redis.call('LPUSH', KEYS[2], cjson.encode(msg))
    end
    if #rows > 0 then redis.call('EXPIRE', KEYS[2], ARGV[3]) end
    return rows
  `, 2, inboxKey(sessionId), readKey(sessionId), limit, new Date().toISOString(), READ_TTL_SECONDS) as string[];
  return raw.map(s => JSON.parse(s));
}

// Conditional edits never recreate a record removed by reading, recall, or clear.
async function editMessage(sessionId: string, id: string, patch: Partial<LiveMessage> | null, from?: string, expectedState?: string, expectedAttempt?: string): Promise<LiveMessage | undefined> {
  const raw = await getRedis().eval(`
    local rows = redis.call('LRANGE', KEYS[1], 0, -1)
    for i, raw in ipairs(rows) do
      local msg = cjson.decode(raw)
      if msg.id == ARGV[1] then
        if ARGV[3] ~= '' and msg.from_session_id ~= ARGV[3] then return nil end
        if ARGV[4] ~= '' and msg.delivery_state ~= ARGV[4] then return nil end
          if ARGV[5] ~= '' and msg.delivery_attempt_id ~= ARGV[5] then return nil end
        if ARGV[2] == 'null' then redis.call('LREM', KEYS[1], 1, raw); return raw end
        for k,v in pairs(cjson.decode(ARGV[2])) do msg[k] = v end
        local updated = cjson.encode(msg)
        redis.call('LSET', KEYS[1], i-1, updated)
        return updated
      end
    end
    return nil
    `, 1, inboxKey(sessionId), id, JSON.stringify(patch), from ?? '', expectedState ?? '', expectedAttempt ?? '') as string | null;
  return raw ? JSON.parse(raw) : undefined;
}

async function withDeliveryLease<T>(sessionId: string, run: () => Promise<T>): Promise<T | undefined> {
  const redis = getRedis();
  // Outside the inbox namespace: the viewer scans that namespace as Redis lists.
  const key = `live-delivery-lock:${keyPrefix()}${sessionId}`;
  const token = generateId();
  if (await redis.set(key, token, 'PX', DELIVERY_LEASE_MS, 'NX') !== 'OK') return undefined;
  let renewing: Promise<unknown> | undefined;
  const heartbeat = setInterval(() => {
    if (renewing) return;
    renewing = redis.eval("if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('PEXPIRE', KEYS[1], ARGV[2]) end return 0", 1, key, token, DELIVERY_LEASE_MS)
      .catch(err => logger.warn({ err, sessionId }, 'Live message delivery lease renewal failed'))
      .finally(() => { renewing = undefined; });
  }, DELIVERY_LEASE_MS / 3);
  heartbeat.unref();
  try { return await run(); }
  finally {
    clearInterval(heartbeat);
    await renewing;
    await redis.eval("if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0", 1, key, token);
  }
}

export async function flushLiveMessageSession(sessionId: string): Promise<LiveTerminalDelivery & { ids: string[] }> {
  return await withDeliveryLease(sessionId, () => flushPendingSession(sessionId))
    ?? { delivered: false, queued: true, ids: [], delivery_error: 'Waiting for recipient delivery.' };
}

async function flushPendingSession(
  sessionId: string,
  opts?: { onlyMessageId?: string; forcePrompt?: boolean },
): Promise<LiveTerminalDelivery & { ids: string[] }> {
  let pending = await checkLiveMessages(sessionId, { peek: true, limit: 10000 });
  // Old pings from before the freshness policy must never replay as ordinary messages.
  for (const message of pending) if (isKeepalive(message) && message.delivery_state === 'queued') await editMessage(sessionId, message.id, null, undefined, 'queued');
  // Recover ordinary failures left by the old stop-on-uncertain policy and
  // interrupted API processes. The delivery lease prevents racing a live send.
  for (const message of pending) {
    if (Date.now() - Date.parse(message.created_at) >= TTL_SECONDS * 1000) {
      await editMessage(sessionId, message.id, null, undefined, message.delivery_state);
      continue;
    }
    if (isKeepalive(message)) continue;
    const staleSend = message.delivery_state === 'sending' &&
      Date.now() - Date.parse(message.delivery_attempted_at ?? message.created_at) >= STALE_SEND_MS;
    if (message.delivery_state === 'failed' || staleSend) {
      await editMessage(sessionId, message.id, { delivery_state: 'queued', retry_at: '' }, undefined, message.delivery_state);
    }
  }
  pending = await checkLiveMessages(sessionId, { peek: true, limit: 10000 });
  const messages = pending.filter(m => !isKeepalive(m))
    .filter(m => !opts?.onlyMessageId || m.id === opts.onlyMessageId)
    .filter(m => m.delivery_state === 'queued' && Date.now() - Date.parse(m.created_at) < TTL_SECONDS * 1000 &&
      (!m.retry_at || Date.parse(m.retry_at) <= Date.now()));
  if (!messages.length) return { delivered: false, queued: false, ids: [] };
  const ids: string[] = [];
  const attemptId = generateId();
  for (const m of messages) {
    if (await editMessage(sessionId, m.id, { delivery_state: 'sending', delivery_attempted_at: new Date().toISOString(), delivery_attempt_id: attemptId }, undefined, 'queued')) ids.push(m.id);
  }
  if (!ids.length) return { delivered: false, queued: false, ids: [] };
  const single = messages.find(m => m.id === ids[0])!;
  const text = ids.length === 1
      ? singleMessageNudge(single)
    : `${ids.length} live messages are waiting. Use check_live_messages to read them.`;
  const result = await deliverLiveNudge(sessionId, text, async () => {
    const pending = await checkLiveMessages(sessionId, { peek: true, limit: 10000 });
    return ids.some(id => pending.some(m => m.id === id && m.delivery_state === 'sending' && m.delivery_attempt_id === attemptId));
  }, { forcePrompt: opts?.forcePrompt });
  const uncertain = !result.delivered && !result.queued && !!result.delivery_error;
  const retryAt = uncertain ? new Date(Date.now() + UNCERTAIN_DELIVERY_RETRY_MS).toISOString() : '';
  if (messages.some(m => ids.includes(m.id) && (m.delivery_error ?? '') !== (result.delivery_error ?? ''))) {
    const details = { sessionId, messageIds: ids, deliveryMethod: result.delivery_method,
      retryable: result.queued || uncertain, retryAt, reason: result.delivery_error,
      delivered: result.delivered,
      previousReasons: [...new Set(messages.filter(m => ids.includes(m.id)).map(m => m.delivery_error ?? ''))],
      queuedAt: messages.filter(m => ids.includes(m.id)).map(m => m.created_at).sort()[0] };
    // Record state changes, not every polling attempt. No message bodies or
    // terminal screen data belong in delivery diagnostics.
    if (uncertain) logger.warn(details, 'Live message terminal delivery unconfirmed; retry scheduled');
    else logger.info(details, result.delivered ? 'Live message delivery resumed' : 'Live message delivery deferred');
  }
  for (const id of ids) await editMessage(sessionId, id, {
    delivery_state: result.delivered ? 'notified' : 'queued',
    delivery_error: result.delivery_error ?? '',
    retry_at: retryAt,
  }, undefined, 'sending', attemptId);
  return { ...result, queued: result.queued || uncertain, ids };
}

function singleMessageNudge(message: LiveMessage): string {
  const nudge = message.nudge_text ?? buildNudge(message.content, message.from_label ?? message.from_session_id, { prefixShort: true });
  // Older queued messages stored this suffix even when their full text was shown.
  if (message.content.replace(/\s+/g, ' ').trim().length <= NUDGE_SHORT_THRESHOLD) {
    return nudge.replace(/ \(use check_live_messages to read\)$/, '');
  }
  return nudge;
}

let worker: ReturnType<typeof setTimeout> | undefined;
let workerRun: Promise<void> | undefined;
let workerStopped = true;
export async function flushQueuedLiveMessages(): Promise<void> {
  const pending = (await listAllInboxes()).filter(inbox =>
    inbox.messages.some(m => ['queued', 'failed', 'sending'].includes(m.delivery_state ?? '')));
  // One broken or slow terminal must not prevent other recipients from being
  // retried. Bound concurrency to avoid overwhelming iTerm's AppleScript API.
  for (let index = 0; index < pending.length; index += 4) {
    const batch = pending.slice(index, index + 4);
    const results = await Promise.allSettled(batch.map(inbox => flushLiveMessageSession(inbox.to_session_id)));
    results.forEach((result, offset) => {
      if (result.status === 'rejected') {
        logger.warn({ err: result.reason, sessionId: batch[offset].to_session_id }, 'Live message recipient retry failed');
      }
    });
  }
}
export function startLiveMessageWorker(): void {
  if (!workerStopped) return;
  workerStopped = false;
  const tick = () => {
    if (workerStopped) return;
    workerRun = flushQueuedLiveMessages().catch(err => logger.warn({ err }, 'Live message retry failed')).finally(() => {
      workerRun = undefined;
      if (!workerStopped) { worker = setTimeout(tick, 1000); worker.unref(); }
    });
  };
  tick();
}
export async function stopLiveMessageWorker(): Promise<void> {
  workerStopped = true;
  clearTimeout(worker);
  await workerRun;
}

export async function countLiveMessages(sessionId: string): Promise<number> {
  const redis = getRedis();
  return redis.llen(inboxKey(sessionId));
}

export interface InboxSummary {
  to_session_id: string;
  count: number;
  messages: LiveMessage[];
  /** Recently-read messages (short-lived tombstones), newest first. */
  read: LiveMessage[];
}

/**
 * Non-destructively read every pending inbox across all sessions, plus any
 * short-lived "✓ read" tombstones. Used by the UI live-message viewer to
 * surface queued messages out-of-band (e.g. when a recipient session's own
 * check_live_messages read path is broken) and to show a brief confirmation
 * after a message is drained. Never clears — this is a peek over the keyspace.
 */
export async function listAllInboxes(): Promise<InboxSummary[]> {
  const redis = getRedis();
  const keys: string[] = [];
  const prefix = keyPrefix();
  const readInfix = 'read:';
  let cursor = '0';
  do {
    const [next, batch] = await redis.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', 100);
    cursor = next;
    keys.push(...batch);
  } while (cursor !== '0');

  const parseList = (raw: string[]): LiveMessage[] =>
    raw
      .map((s) => {
        try { return JSON.parse(s) as LiveMessage; } catch { return null; }
      })
      .filter((m): m is LiveMessage => m != null);

  // Group both the pending inbox key and the read-tombstone key for a session
  // under one summary, so an inbox with only tombstones still surfaces.
  const bySession = new Map<string, InboxSummary>();
  const ensure = (sid: string): InboxSummary => {
    let s = bySession.get(sid);
    if (!s) { s = { to_session_id: sid, count: 0, messages: [], read: [] }; bySession.set(sid, s); }
    return s;
  };

  for (const key of keys) {
    const suffix = key.slice(prefix.length);
    const raw = await redis.lrange(key, 0, -1);
    if (raw.length === 0) continue;
    if (suffix.startsWith(readInfix)) {
      ensure(suffix.slice(readInfix.length)).read = parseList(raw);
    } else {
      const summary = ensure(suffix);
      summary.messages = parseList(raw);
      summary.count = summary.messages.length;
    }
  }

  return [...bySession.values()];
}

/** Manual retry uses the same queue; forcePrompt skips iTerm prompt inspection. */
export async function redeliverLiveMessage(
  toSessionId: string,
  messageId: string,
  opts?: { forcePrompt?: boolean },
): Promise<LiveTerminalDelivery & { found: boolean; message?: LiveMessage }> {
  const result = await withDeliveryLease(toSessionId, async () => {
    // Explicit retry may recover an unconfirmed send left by a process exit.
    const message = await editMessage(toSessionId, messageId, { delivery_state: 'queued', delivery_error: '', retry_at: '' });
    if (!message) return { found: false, delivered: false, queued: false };
    const delivery = await flushPendingSession(toSessionId, opts?.forcePrompt
      ? { onlyMessageId: messageId, forcePrompt: true }
      : undefined);
    return { found: true, ...delivery, delivered: delivery.delivered && delivery.ids.includes(messageId), message };
  });
  if (result) return result;
  const message = (await checkLiveMessages(toSessionId, { peek: true, limit: 10000 })).find(m => m.id === messageId);
  return { found: !!message, delivered: false, queued: message?.delivery_state === 'queued', delivery_error: 'Recipient delivery is already in progress.', message };
}

/**
 * Build the terminal nudge text for a message. Shared by deliverLiveMessage
 * (first send) and redeliverLiveMessage (manual retry) so both paths produce
 * identical text. Short messages are typed in full; long ones get a preview
 * plus a check_live_messages hint.
 */
function buildNudge(content: string, fromLabel: string, opts?: { prefixShort?: boolean }): string {
  const flat = content.replace(/\s+/g, ' ').trim();
  const isShort = flat.length <= NUDGE_SHORT_THRESHOLD;
  return isShort
    ? (opts?.prefixShort ? `Live message from ${fromLabel}: ${flat}` : flat)
    : `Message from ${fromLabel}: ${flat.slice(0, NUDGE_PREVIEW_LEN)}… (use check_live_messages to read)`;
}

export async function deleteLiveMessage(toSessionId: string, messageId: string, fromSessionId: string): Promise<{ deleted: boolean; message?: LiveMessage }> {
  const message = await editMessage(toSessionId, messageId, null, fromSessionId);
  return { deleted: !!message, message };
}

export async function dismissLiveMessage(toSessionId: string, messageId: string): Promise<{ deleted: boolean; message?: LiveMessage }> {
  const message = await editMessage(toSessionId, messageId, null);
  return { deleted: !!message, message };
}

export async function clearLiveMessages(sessionId: string): Promise<number> {
  const redis = getRedis();
  const key = inboxKey(sessionId);
  const count = await redis.llen(key);
  await redis.del(key);
  return count;
}
