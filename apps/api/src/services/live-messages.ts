import { execFile } from 'child_process';
import { promisify } from 'util';
import { getRedis } from './redis';
import { getActiveSessionBySessionId } from './active-sessions';
import { findDaemonPtyForSession, findPtyIdByPid, writeToPty } from './pty-daemon';

const execFileAsync = promisify(execFile);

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
}

export interface LiveDeliveryResult {
  message: LiveMessage;
  delivered: boolean;
  delivery_method?: 'iterm' | 'daemon-pty';
  delivery_error?: string;
}

const DEFAULT_KEY_PREFIX = 'livemsg:';
const TTL_SECONDS = 86400; // 24 hours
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
  opts?: { persist?: boolean; fromLabel?: string; nudgeText?: string }
): Promise<LiveMessage> {
  const msg: LiveMessage = {
    id: generateId(),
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

/**
 * Send a live message and attempt synchronous iTerm2 delivery so the agent
 * receives it without waiting for its next prompt. The full content is typed
 * into the terminal as user input when short enough; longer messages get a
 * preview nudge with a `check_live_messages` hint and full content persisted
 * to Redis.
 *
 * Returns the LiveMessage record. The `delivered` flag indicates whether the
 * iTerm delivery succeeded (the message was typed into the terminal).
 */
export async function deliverLiveMessage(
  fromSessionId: string,
  toSessionId: string,
  content: string,
  opts?: {
    fromNickname?: string;
    senderLabel?: string;
    /**
     * Whether to persist the message to the recipient's inbox when synchronous
     * terminal delivery misses. Defaults to true — every ordinary caller wants
     * the message to survive so the recipient can read it later.
     *
     * Voice exchanges set this false: an undelivered voice prompt carries an
     * exchange marker that is released immediately, so a persisted copy read
     * later would have no return path and the agent would answer into the void.
     * A long message that WAS delivered still persists, so full text remains
     * retrievable.
     */
    persistOnFailure?: boolean;
  },
): Promise<LiveDeliveryResult> {
  const sender = opts?.senderLabel
    ?? (opts?.fromNickname
      ? `${opts.fromNickname} (${fromSessionId})`
      : fromSessionId);
  const prefixShort = !!(opts?.fromNickname || opts?.senderLabel);
  const nudge = buildNudge(content, sender, { prefixShort });
  const isShort = content.replace(/\s+/g, ' ').trim().length <= NUDGE_SHORT_THRESHOLD;

  let delivered = false;
  let deliveryMethod: LiveDeliveryResult['delivery_method'];
  let deliveryError: string | undefined;
  try {
    const session = await getActiveSessionBySessionId(toSessionId);
    // iTerm-registered sessions get the osascript path. Daemon-owned PTYs
    // (chat-spawned claude / codex) have no terminal_session_id, so we write
    // the bytes directly into the PTY instead. Look up by PID since the
    // daemon's terminalKey can be cwd-based or sessionId-based depending on
    // how the PTY was spawned.
    if (session?.terminal_session_id) {
      const result = await deliverViaIterm(session.terminal_session_id, nudge);
      delivered = result.delivered;
      deliveryMethod = 'iterm';
      deliveryError = result.error;
    } else if (session?.pid) {
      const result = await deliverViaDaemonPty(toSessionId, nudge, session.pid);
      delivered = result.delivered;
      deliveryMethod = 'daemon-pty';
      deliveryError = result.error;
    }
  } catch (err: any) {
    delivered = false;
    deliveryError = err?.message || String(err);
  }

  // Persist only if the iTerm delivery missed or the message is too long to inline.
  // Ordinary rule: a short message that landed in the terminal needs no inbox
  // copy. Everything else persists so it can be read later.
  // persistOnFailure=false additionally suppresses the copy when delivery
  // MISSED, without affecting the delivered-long case.
  const persistOnFailure = opts?.persistOnFailure ?? true;
  const persist = !(isShort && delivered) && (delivered || persistOnFailure);
  const message = await sendLiveMessage(fromSessionId, toSessionId, content, {
    persist,
    fromLabel: sender,
    nudgeText: nudge,
  });
  return { message, delivered, delivery_method: deliveryMethod, delivery_error: deliveryError };
}

export async function checkLiveMessages(
  sessionId: string,
  opts?: { limit?: number; peek?: boolean }
): Promise<LiveMessage[]> {
  const redis = getRedis();
  const key = inboxKey(sessionId);
  const limit = opts?.limit ?? 50;

  const raw = await redis.lrange(key, 0, limit - 1);

  if (!opts?.peek && raw.length > 0) {
    // Clear read messages
    await redis.ltrim(key, raw.length, -1);
    // Leave a short-lived read tombstone per cleared message so the viewer can
    // show a "✓ read" confirmation instead of the row vanishing instantly.
    const rkey = readKey(sessionId);
    const readAt = new Date().toISOString();
    // `raw` is newest-first (inbox uses lpush). LPUSH with multiple args leaves
    // the last arg at the head, so reverse first to keep the tombstone list
    // newest-first too — matching the pending-message ordering in the viewer.
    const tombstones = raw
      .map((s) => {
        const msg = JSON.parse(s) as LiveMessage;
        return JSON.stringify({ ...msg, read_at: readAt });
      })
      .reverse();
    await redis.lpush(rkey, ...tombstones);
    await redis.expire(rkey, READ_TTL_SECONDS);
  }

  return raw.map((s) => JSON.parse(s) as LiveMessage);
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

/**
 * Re-attempt synchronous delivery (iTerm or daemon-PTY) of a message that is
 * already sitting in the recipient's Redis inbox, without creating a duplicate
 * record. Looks the message up by id, rebuilds the same nudge text
 * deliverLiveMessage uses, and re-runs the terminal delivery path.
 */
export async function redeliverLiveMessage(
  toSessionId: string,
  messageId: string,
): Promise<{ found: boolean; delivered: boolean; delivery_method?: LiveDeliveryResult['delivery_method']; delivery_error?: string; message?: LiveMessage }> {
  const redis = getRedis();
  const raw = await redis.lrange(inboxKey(toSessionId), 0, -1);
  const entry = raw.find((s) => {
    try { return (JSON.parse(s) as LiveMessage).id === messageId; } catch { return false; }
  });
  if (!entry) return { found: false, delivered: false };
  const message = JSON.parse(entry) as LiveMessage;

  const nudge = message.nudge_text
    ?? buildNudge(message.content, message.from_label ?? message.from_session_id, { prefixShort: !!message.from_label });

  let delivered = false;
  let deliveryMethod: LiveDeliveryResult['delivery_method'];
  let deliveryError: string | undefined;
  try {
    const session = await getActiveSessionBySessionId(toSessionId);
    if (session?.terminal_session_id) {
      const result = await deliverViaIterm(session.terminal_session_id, nudge);
      delivered = result.delivered;
      deliveryMethod = 'iterm';
      deliveryError = result.error;
    } else if (session?.pid) {
      const result = await deliverViaDaemonPty(toSessionId, nudge, session.pid);
      delivered = result.delivered;
      deliveryMethod = 'daemon-pty';
      deliveryError = result.error;
    } else {
      deliveryError = 'recipient session is not active (no terminal or PTY to deliver to)';
    }
  } catch (err: any) {
    delivered = false;
    deliveryError = err?.message || String(err);
  }

  return { found: true, delivered, delivery_method: deliveryMethod, delivery_error: deliveryError, message };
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

export async function deleteLiveMessage(
  toSessionId: string,
  messageId: string,
  fromSessionId: string
): Promise<{ deleted: boolean; message?: LiveMessage }> {
  const redis = getRedis();
  const key = inboxKey(toSessionId);

  const raw = await redis.lrange(key, 0, -1);

  for (const entry of raw) {
    const msg = JSON.parse(entry) as LiveMessage;
    if (msg.id === messageId) {
      if (msg.from_session_id !== fromSessionId) {
        return { deleted: false };
      }
      await redis.lrem(key, 1, entry);
      return { deleted: true, message: msg };
    }
  }

  return { deleted: false };
}

export async function dismissLiveMessage(
  toSessionId: string,
  messageId: string,
): Promise<{ deleted: boolean; message?: LiveMessage }> {
  const redis = getRedis();
  const key = inboxKey(toSessionId);
  const raw = await redis.lrange(key, 0, -1);

  for (const entry of raw) {
    const msg = JSON.parse(entry) as LiveMessage;
    if (msg.id === messageId) {
      await redis.lrem(key, 1, entry);
      return { deleted: true, message: msg };
    }
  }

  return { deleted: false };
}

export async function clearLiveMessages(sessionId: string): Promise<number> {
  const redis = getRedis();
  const key = inboxKey(sessionId);
  const count = await redis.llen(key);
  await redis.del(key);
  return count;
}

/**
 * Deliver a nudge to a daemon-owned PTY (chat-spawned claude / codex) by
 * writing the message bytes directly into the PTY's stdin. claude reads it
 * as user input and submits on the trailing CR. Returns { delivered: false }
 * if no daemon PTY is currently hosting the session.
 *
 * Looks up the PTY by `pid` first (works for both fresh-spawn and resume
 * keys), then falls back to a sessionId-based key probe.
 */
export async function deliverViaDaemonPty(
  sessionId: string,
  nudgeText: string,
  pid?: number | null,
): Promise<{ delivered: boolean; error?: string }> {
  try {
    let ptyId: string | null = null;
    if (pid) ptyId = await findPtyIdByPid(pid);
    if (!ptyId) ptyId = await findDaemonPtyForSession(sessionId);
    if (!ptyId) return { delivered: false };
    // Two-step write mirrors the iTerm path: type the text first, then a
    // separate CR to land outside any bracketed-paste envelope claude may
    // have set up around the typed run.
    await writeToPty(ptyId, nudgeText);
    await writeToPty(ptyId, '\r');
    return { delivered: true };
  } catch (err: any) {
    return { delivered: false, error: err?.message || String(err) };
  }
}

/**
 * Deliver a nudge to an iTerm2 terminal session via osascript `write text`.
 * This types the message into the target terminal as user input, triggering
 * Claude Code's UserPromptSubmit hook which checks for live messages.
 */
export async function deliverViaIterm(
  terminalSessionId: string,
  nudgeText: string
): Promise<{ delivered: boolean; error?: string }> {
  try {
    const normalizedTerminalSessionId = terminalSessionId.trim().split(':').pop() || terminalSessionId;
    const escaped = nudgeText.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    // Two-step write: text without newline, then a standalone newline.
    // Claude Code's TUI uses bracketed paste mode, so a trailing \n inside the
    // paste envelope is treated as a literal newline rather than Enter. Sending
    // the Return as a separate write lands it outside the paste block.
    const script = `
tell application "iTerm2"
  repeat with w in windows
    repeat with t in tabs of w
      repeat with s in sessions of t
        if id of s is "${normalizedTerminalSessionId}" then
          tell s to write text "${escaped}" newline no
          delay 0.05
          tell s to write text ""
          return "ok"
        end if
      end repeat
    end repeat
  end repeat
end tell
return "not_found"`;

    const { stdout } = await execFileAsync('osascript', ['-e', script], { timeout: 5000 });
    return { delivered: stdout.trim() === 'ok' };
  } catch (err: any) {
    return { delivered: false, error: err.message || String(err) };
  }
}
