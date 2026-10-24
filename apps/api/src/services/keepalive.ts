import { getActiveSessionBySessionId } from './active-sessions';
import { inspectConversationActivity, KEEPALIVE_IDLE_MS } from './conversation-activity';
import { resolveLiveTranscriptPath } from './live-transcript-path';
import { getRedis } from './redis';
import { DEFAULT_PING_QUIET_HOURS, isPingAfterCutoff, type PingQuietHours } from './keepalive-policy';

export function isKeepalive(message: { from_session_id: string; content: string }): boolean {
  return message.from_session_id === 'system:kdag-ping' && message.content === 'ping';
}
function clockKey(id: string): string {
  return `keepalive-clock:${process.env.LIVE_MESSAGES_KEY_PREFIX || 'livemsg:'}${id}`;
}
export async function markKeepaliveAttempt(id: string, at = Date.now()): Promise<void> {
  await getRedis().set(clockKey(id), String(at), 'EX', 172800);
}

/** Reevaluate on selection and immediately before typing; heartbeats do not count. */
export async function keepaliveSkipReason(id: string, quiet: PingQuietHours = DEFAULT_PING_QUIET_HOURS, now = new Date()): Promise<string | undefined> {
  if (isPingAfterCutoff(now, quiet)) return 'daily_cutoff';
  const session = await getActiveSessionBySessionId(id);
  if (!session || session.status !== 'active') return 'inactive';
  const path = await resolveLiveTranscriptPath(session);
  const activity = await inspectConversationActivity(path, now, quiet.timezone);
  if (quiet.enabled && !activity.hasPrompt) return activity.reason ?? 'no_human_prompt_today';
  if (activity.reason === 'transcript_not_found') return activity.reason;
  const lastPing = Number(await getRedis().get(clockKey(id))) || 0;
  const lastActivity = activity.lastActivityAt ? Date.parse(activity.lastActivityAt) : 0;
  if (now.getTime() - Math.max(lastActivity, lastPing) < KEEPALIVE_IDLE_MS) return 'recent_activity';
}
