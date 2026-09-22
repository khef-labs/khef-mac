import { randomUUID } from 'crypto';
import { getRedis } from './redis';
import { deliverLiveMessage } from './live-messages';

/**
 * Voice exchanges: the return channel for the native macOS Voice app.
 *
 * The app is not a registered session (it has no JSONL transcript), so it
 * cannot be addressed via the generic live-message routes — those resolve the
 * recipient and 404 on a miss. Instead each voice send creates an *exchange*
 * with its own UUID, and the agent's reply is routed back by that UUID.
 *
 * The critical property is that an exchange is armed by OBSERVATION, not by
 * elapsed time. A send-time marker with a TTL is causally racy: if the target
 * session happens to be finishing an ordinary turn, that Stop would consume the
 * marker and speak the wrong reply. No TTL value fixes an ordering bug.
 *
 * Lifecycle:
 *   created  — reserved against the target, prompt delivered with a marker
 *   armed    — UserPromptSubmit saw that exact marker in the prompt text
 *   claimed  — Stop consumed it exactly once; reply enqueued to the instance
 *
 * Only an `armed` exchange can be claimed, so a Stop from unrelated work finds
 * nothing to consume.
 */

const EXCHANGE_PREFIX = 'khef:voice:exchange:';
const RESERVATION_PREFIX = 'khef:voice:target:';
const INBOX_PREFIX = 'khef:voice:inbox:';
const INSTANCE_REGISTRY_KEY = 'khef:voice:instances';

/** Cleanup bound, not the UX timeout. The app surfaces progress well before this. */
const EXCHANGE_TTL_SECONDS = 900; // 15 minutes
const INBOX_TTL_SECONDS = 86400; // 24 hours, matching live messages
export const VOICE_INSTANCE_LIVE_WINDOW_MS = 45_000;
export const VOICE_DIRECT_CONTENT_MAX_UTF16 = 20_000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type ExchangeStatus = 'created' | 'armed' | 'claimed';

export interface VoiceExchange {
  id: string;
  instance_id: string;
  target_session_id: string;
  /** Human-readable target name, captured at creation. Stop cannot supply one. */
  target_label?: string;
  status: ExchangeStatus;
  created_at: string;
  expires_at: string;
  armed_at?: string;
  claimed_at?: string;
}

export interface VoiceReply {
  id: string;
  exchange_id: string | null;
  target_session_id: string;
  target_label?: string;
  content: string;
  created_at: string;
}

export class VoiceExchangeError extends Error {
  constructor(message: string, readonly statusCode: number) {
    super(message);
    this.name = 'VoiceExchangeError';
  }
}

export function isCanonicalUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

const exchangeKey = (id: string) => `${EXCHANGE_PREFIX}${id}`;
const reservationKey = (sessionId: string) => `${RESERVATION_PREFIX}${sessionId}`;
const inboxKey = (instanceId: string) => `${INBOX_PREFIX}${instanceId}`;

export interface VoiceInstance {
  id: string;
  last_seen_at: string;
}

export function validateDirectVoiceContent(content: unknown): asserts content is string {
  if (typeof content !== 'string' || !content.trim()) {
    throw new VoiceExchangeError('content must be a non-empty string', 400);
  }
  // JavaScript string length is UTF-16 code units, matching the MCP contract.
  if (content.length > VOICE_DIRECT_CONTENT_MAX_UTF16) {
    throw new VoiceExchangeError(
      `content must be at most ${VOICE_DIRECT_CONTENT_MAX_UTF16} UTF-16 code units`,
      400,
    );
  }
}

/** Refresh the Voice app instance lease from its unconditional inbox poll. */
export async function touchVoiceInstance(instanceId: string, now = Date.now()): Promise<void> {
  if (!isCanonicalUuid(instanceId)) {
    throw new VoiceExchangeError('instance_id must be a canonical lowercase UUID', 400);
  }
  await getRedis().zadd(INSTANCE_REGISTRY_KEY, now, instanceId);
}

/**
 * Enumerate live Voice app instances, pruning at the exact 45-second boundary.
 * Prune + read share one Redis transaction so callers never auto-resolve an
 * entry that this operation has already classified as expired.
 */
export async function listLiveVoiceInstances(now = Date.now()): Promise<VoiceInstance[]> {
  const cutoff = now - VOICE_INSTANCE_LIVE_WINDOW_MS;
  const results = await getRedis()
    .multi()
    .zremrangebyscore(INSTANCE_REGISTRY_KEY, '-inf', cutoff)
    .zrevrange(INSTANCE_REGISTRY_KEY, 0, -1, 'WITHSCORES')
    .exec();
  const raw = (results?.[1]?.[1] ?? []) as string[];
  const instances: VoiceInstance[] = [];
  for (let i = 0; i < raw.length; i += 2) {
    const score = Number(raw[i + 1]);
    if (Number.isFinite(score)) {
      instances.push({ id: raw[i], last_seen_at: new Date(score).toISOString() });
    }
  }
  return instances;
}

/**
 * A direct reply has no exchange or reservation. Liveness check, enqueue and
 * TTL refresh are one Redis operation, so an instance cannot expire between a
 * JavaScript preflight and the push.
 */
const DIRECT_REPLY_SCRIPT = `
local seen = redis.call('ZSCORE', KEYS[1], ARGV[1])
if not seen or tonumber(seen) <= tonumber(ARGV[2]) then
  return 0
end
redis.call('RPUSH', KEYS[2], ARGV[3])
redis.call('EXPIRE', KEYS[2], tonumber(ARGV[4]))
return 1
`;

export async function enqueueDirectVoiceReply(params: {
  instanceId: string;
  sourceSessionId: string;
  sourceLabel: string;
  content: string;
  now?: number;
}): Promise<VoiceReply> {
  if (!isCanonicalUuid(params.instanceId)) {
    throw new VoiceExchangeError('instance_id must be a canonical lowercase UUID', 400);
  }
  if (!params.sourceSessionId) {
    throw new VoiceExchangeError('source_session_id is required', 400);
  }
  validateDirectVoiceContent(params.content);

  const now = params.now ?? Date.now();
  const reply: VoiceReply = {
    id: randomUUID(),
    exchange_id: null,
    target_session_id: params.sourceSessionId,
    target_label: params.sourceLabel,
    content: params.content,
    created_at: new Date(now).toISOString(),
  };
  const inserted = (await getRedis().eval(
    DIRECT_REPLY_SCRIPT,
    2,
    INSTANCE_REGISTRY_KEY,
    inboxKey(params.instanceId),
    params.instanceId,
    String(now - VOICE_INSTANCE_LIVE_WINDOW_MS),
    JSON.stringify(reply),
    String(INBOX_TTL_SECONDS),
  )) as number;
  if (inserted !== 1) {
    throw new VoiceExchangeError('Voice app instance is not running or has expired', 404);
  }
  return reply;
}

/**
 * The marker embedded in the delivered prompt. UserPromptSubmit matches on this
 * exact string to arm the exchange, so the format is load-bearing — changing it
 * means changing the hook in lib/utils/hooks/hooks.reference.json too.
 */
export function buildMarker(exchangeId: string): string {
  return `[khef-voice:${exchangeId}]`;
}

export function extractMarker(prompt: string): string | null {
  const match = prompt.match(/\[khef-voice:([0-9a-f-]{36})\]/);
  return match && isCanonicalUuid(match[1]) ? match[1] : null;
}

async function readExchange(id: string): Promise<VoiceExchange | null> {
  const raw = await getRedis().get(exchangeKey(id));
  return raw ? (JSON.parse(raw) as VoiceExchange) : null;
}

/**
 * Reserve the target and write the exchange record in one step.
 *
 * Doing these as two commands left a wedge: if the second failed or the process
 * died between them, the target stayed locked for the full TTL with no exchange
 * record — and releaseExchange could not clear it, because it reads that record
 * first. Fifteen minutes of a target that cannot be voiced or cancelled.
 *
 * KEYS: 1=reservation 2=exchange   ARGV: 1=exchangeId 2=exchangeJson 3=ttl
 * Returns 1 on success, 0 when the target is already reserved.
 */
const CREATE_SCRIPT = `
if redis.call('SET', KEYS[1], ARGV[1], 'EX', tonumber(ARGV[3]), 'NX') == false then
  return 0
end
redis.call('SET', KEYS[2], ARGV[2], 'EX', tonumber(ARGV[3]))
return 1
`;

/**
 * Create an exchange and deliver the marked prompt.
 *
 * Reservation and record are written atomically (see CREATE_SCRIPT). V1 permits
 * at most one unresolved exchange per target session: without that, two prompts in flight
 * against the same session produce ambiguous Stop ownership even though their
 * UUIDs differ — the Stop can only tell us *which session* finished, not which
 * prompt it was answering.
 *
 * If delivery fails we release the reservation and report it. The caller must
 * not enter its awaiting state, because an undelivered prompt will never be
 * seen by UserPromptSubmit and so can never be armed.
 */
export async function createVoiceExchange(params: {
  instanceId: string;
  targetSessionId: string;
  content: string;
  senderLabel?: string;
  targetLabel?: string;
}): Promise<{ exchange: VoiceExchange; delivered: boolean; delivery_error?: string }> {
  const { instanceId, targetSessionId, content } = params;

  if (!isCanonicalUuid(instanceId)) {
    throw new VoiceExchangeError('instance_id must be a canonical lowercase UUID', 400);
  }
  if (!targetSessionId || !content?.trim()) {
    throw new VoiceExchangeError('target_session_id and content are required', 400);
  }

  const redis = getRedis();
  const id = randomUUID();
  const now = new Date();
  const exchange: VoiceExchange = {
    id,
    instance_id: instanceId,
    target_session_id: targetSessionId,
    ...(params.targetLabel ? { target_label: params.targetLabel } : {}),
    status: 'created',
    created_at: now.toISOString(),
    expires_at: new Date(now.getTime() + EXCHANGE_TTL_SECONDS * 1000).toISOString(),
  };

  const created = (await redis.eval(
    CREATE_SCRIPT,
    2,
    reservationKey(targetSessionId),
    exchangeKey(id),
    id,
    JSON.stringify(exchange),
    String(EXCHANGE_TTL_SECONDS),
  )) as number;

  if (created === 0) {
    throw new VoiceExchangeError(
      `Target "${targetSessionId}" already has an unresolved voice exchange`,
      409,
    );
  }

  // Marker first so it survives any truncation the transport applies.
  const markedContent = `${buildMarker(id)} ${content.trim()}`;

  let delivered = false;
  let deliveryError: string | undefined;
  try {
    // persistOnFailure: false — a missed voice prompt must never linger in the
    // target's generic inbox. The exchange is released immediately below, so a
    // copy read later would have no return path and the agent would answer into
    // the void. Suppressing the write outright beats deleting it afterwards:
    // a persist-then-delete pair leaves a window where another reader can
    // observe the ghost, and a swallowed delete failure permits it outright.
    const result = await deliverLiveMessage('khef:voice', targetSessionId, markedContent, {
      senderLabel: params.senderLabel ?? 'voice',
      persistOnFailure: false,
    });
    delivered = result.delivered;
    deliveryError = result.delivery_error;
  } catch (err) {
    deliveryError = err instanceof Error ? err.message : String(err);
  }

  if (!delivered) {
    await releaseExchange(id);
    return { exchange: { ...exchange, status: 'created' }, delivered: false, delivery_error: deliveryError };
  }

  return { exchange, delivered: true };
}

/**
 * Arm an exchange. Called from UserPromptSubmit when the hook sees the marker
 * in the prompt text, which is the only proof the target actually received it.
 *
 * Compare-and-act: read, status flip, and both TTL refreshes happen in one step.
 *
 * Doing these separately left a crash window where the exchange TTL was
 * refreshed but the reservation's was not — after which the reservation could
 * expire while a legitimate armed exchange remained, making it unclaimable
 * (claim resolves the exchange *via* the reservation).
 *
 * KEYS: 1=exchange 2=reservation
 * ARGV: 1=sessionId 2=armedAt 3=ttl 4=expiresAt 5=exchangeId
 */
const ARM_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then return nil end

local ex = cjson.decode(raw)
if ex.status ~= 'created' then return nil end
if ex.target_session_id ~= ARGV[1] then return nil end

-- The reservation must still belong to this exchange.
local reservation = redis.call('GET', KEYS[2])
if reservation ~= ARGV[5] then return nil end

ex.status = 'armed'
ex.armed_at = ARGV[2]
ex.expires_at = ARGV[4]

redis.call('SET', KEYS[1], cjson.encode(ex), 'EX', tonumber(ARGV[3]))
redis.call('EXPIRE', KEYS[2], tonumber(ARGV[3]))

return cjson.encode(ex)
`;

export async function armVoiceExchange(exchangeId: string, sessionId: string): Promise<VoiceExchange | null> {
  if (!isCanonicalUuid(exchangeId)) return null;
  const now = new Date();

  const armed = (await getRedis().eval(
    ARM_SCRIPT,
    2,
    exchangeKey(exchangeId),
    reservationKey(sessionId),
    sessionId,
    now.toISOString(),
    String(EXCHANGE_TTL_SECONDS),
    new Date(now.getTime() + EXCHANGE_TTL_SECONDS * 1000).toISOString(),
    exchangeId,
  )) as string | null;

  return armed ? (JSON.parse(armed) as VoiceExchange) : null;
}

/**
 * Claim the armed exchange for a session and enqueue the reply.
 *
 * Called from Stop. Idempotent by construction: the claim is a Lua CAS on
 * status, so a duplicate Stop (or a Stop racing another) finds the exchange
 * already `claimed` and returns null rather than enqueueing twice.
 *
 * `stop_hook_active` is only Claude Code's re-entrancy guard — it is NOT an
 * idempotency mechanism and must not be relied on for this.
 *
 * Claim + enqueue happen in ONE Lua call. An earlier version marked the exchange claimed, deleted the reservation, then
 * pushed the reply from JS. A crash or Redis error in that window lost the
 * agent's answer permanently — and irrecoverably, because the CAS then refused
 * the retried Stop. The enqueue must be part of the same atomic step as the
 * status flip.
 *
 * Reads the reservation *inside* the script too: a pre-eval GET leaves a window
 * where the reservation can be swapped by a successor exchange between the read
 * and the claim. Ownership is verified exactly (reservation must still point at
 * this exchange) before anything is deleted.
 *
 * KEYS: 1=reservation (numkeys=1; the exchange and inbox keys are built in-script
 *       from the prefixes in ARGV, since their names depend on values read here)
 * ARGV: 1=sessionId 2=claimedAt 3=ttl 4=replyJsonTemplate 5=inboxTtl 6=exchangeKeyPrefix 7=inboxKeyPrefix 8=expiresAt
 */
const CLAIM_SCRIPT = `
local reservation = redis.call('GET', KEYS[1])
if not reservation then return nil end

local exKey = ARGV[6] .. reservation
local raw = redis.call('GET', exKey)
if not raw then return nil end

local ex = cjson.decode(raw)
if ex.status ~= 'armed' then return nil end
if ex.target_session_id ~= ARGV[1] then return nil end

ex.status = 'claimed'
ex.claimed_at = ARGV[2]
ex.expires_at = ARGV[8]

local reply = cjson.decode(ARGV[4])
reply.exchange_id = ex.id
if ex.target_label then reply.target_label = ex.target_label end

local inboxKey = ARGV[7] .. ex.instance_id

redis.call('SET', exKey, cjson.encode(ex), 'EX', tonumber(ARGV[3]))
redis.call('DEL', KEYS[1])
redis.call('RPUSH', inboxKey, cjson.encode(reply))
redis.call('EXPIRE', inboxKey, tonumber(ARGV[5]))

return cjson.encode(reply)
`;

export async function claimVoiceExchange(
  sessionId: string,
  content: string,
): Promise<VoiceReply | null> {
  const redis = getRedis();
  const now = new Date();

  // Built before the eval so the whole claim-and-enqueue is one atomic step.
  const replyTemplate = {
    id: randomUUID(),
    exchange_id: null,
    target_session_id: sessionId,
    // target_label is copied from the exchange inside the Lua script. Stop has
    // no idea what the target is called, so creation is the only authority.
    content,
    created_at: now.toISOString(),
  };

  const claimed = (await redis.eval(
    CLAIM_SCRIPT,
    1,
    reservationKey(sessionId),
    sessionId,
    now.toISOString(),
    String(EXCHANGE_TTL_SECONDS),
    JSON.stringify(replyTemplate),
    String(INBOX_TTL_SECONDS),
    EXCHANGE_PREFIX,
    INBOX_PREFIX,
    new Date(now.getTime() + EXCHANGE_TTL_SECONDS * 1000).toISOString(),
  )) as string | null;

  return claimed ? (JSON.parse(claimed) as VoiceReply) : null;
}

/**
 * Peek at pending replies. Non-destructive by design — the app ACKs a specific
 * id once playback has begun.
 *
 * Peek-then-drain would be racy: an LPUSH landing between the two calls means
 * the drain removes a message the caller never saw, which then replays.
 */
export async function peekVoiceReplies(instanceId: string, limit = 20): Promise<VoiceReply[]> {
  if (!isCanonicalUuid(instanceId)) {
    throw new VoiceExchangeError('instance_id must be a canonical lowercase UUID', 400);
  }
  // Replies are RPUSHed, so index 0 is the oldest. Playback is sequential in
  // ARRIVAL order, so this window is already correct — do not reverse it.
  const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 100) : 20;
  const raw = await getRedis().lrange(inboxKey(instanceId), 0, safeLimit - 1);
  return raw.map((s) => JSON.parse(s) as VoiceReply);
}

/** Remove exactly one reply by id. LREM matches the serialized member, so a concurrent enqueue is untouched. */
export async function ackVoiceReply(instanceId: string, replyId: string): Promise<boolean> {
  if (!isCanonicalUuid(instanceId)) {
    throw new VoiceExchangeError('instance_id must be a canonical lowercase UUID', 400);
  }
  const redis = getRedis();
  const key = inboxKey(instanceId);
  const raw = await redis.lrange(key, 0, -1);
  const match = raw.find((s) => {
    try {
      return (JSON.parse(s) as VoiceReply).id === replyId;
    } catch {
      return false;
    }
  });
  if (!match) return false;
  const removed = await redis.lrem(key, 1, match);
  return removed > 0;
}

/**
 * Release an exchange and its target reservation.
 *
 * Backs user-initiated Cancel. The exchange record is deleted outright, so a
 * later Stop finds no reservation and becomes a no-op.
 *
 * Deletes the reservation only if it still points at THIS exchange. A separate
 * GET-then-DEL let a successor exchange reserve the same target between the two
 * calls and then be cancelled by the older exchange's release.
 *
 * KEYS: 1=exchange 2=reservation   ARGV: 1=exchangeId
 */
const RELEASE_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end

local reservation = redis.call('GET', KEYS[2])
if reservation == ARGV[1] then
  redis.call('DEL', KEYS[2])
end

redis.call('DEL', KEYS[1])
return 1
`;

export async function releaseExchange(exchangeId: string): Promise<boolean> {
  if (!isCanonicalUuid(exchangeId)) return false;
  const exchange = await readExchange(exchangeId);
  if (!exchange) return false;

  const released = (await getRedis().eval(
    RELEASE_SCRIPT,
    2,
    exchangeKey(exchangeId),
    reservationKey(exchange.target_session_id),
    exchangeId,
  )) as number;

  return released === 1;
}

export async function getVoiceExchange(exchangeId: string): Promise<VoiceExchange | null> {
  return readExchange(exchangeId);
}
