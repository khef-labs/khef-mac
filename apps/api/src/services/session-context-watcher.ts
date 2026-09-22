import { query } from '../db/client';
import { logger } from '../lib/logger';
import { getCachedActiveSessions } from './active-sessions';
import { clearNotification, getNotification, listNotifications, raiseNotification, type NotificationSeverity } from './notifications';

const log = logger.child({ component: 'session-context-watcher' });

const CHECK_INTERVAL_MS = 60_000;

interface Tier {
  threshold: number; // 0..1
  severity: NotificationSeverity;
  label: string;
}

const DEFAULT_TIERS: Tier[] = [
  { threshold: 0.50, severity: 'info', label: '50%' },
  { threshold: 0.75, severity: 'warning', label: '75%' },
  { threshold: 0.90, severity: 'error', label: '90%' },
];

// Tier configs are for warning/escalation tiers — 'success' would be wrong here
// and is intentionally excluded from VALID_SEVERITIES even though the
// NotificationSeverity union accepts it.
const VALID_SEVERITIES: NotificationSeverity[] = ['info', 'warning', 'error'];

function parseTiers(raw: string | null): Tier[] {
  if (!raw) return DEFAULT_TIERS;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return DEFAULT_TIERS;
    const tiers: Tier[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object') continue;
      const threshold = Number((entry as Record<string, unknown>).threshold);
      const severity = (entry as Record<string, unknown>).severity;
      if (!Number.isFinite(threshold) || threshold <= 0 || threshold >= 1) continue;
      if (typeof severity !== 'string' || !VALID_SEVERITIES.includes(severity as NotificationSeverity)) continue;
      tiers.push({
        threshold,
        severity: severity as NotificationSeverity,
        label: `${Math.round(threshold * 100)}%`,
      });
    }
    if (tiers.length === 0) return DEFAULT_TIERS;
    tiers.sort((a, b) => a.threshold - b.threshold);
    return tiers;
  } catch {
    return DEFAULT_TIERS;
  }
}

let interval: NodeJS.Timeout | null = null;
const suppressedCompactionBySession = new Map<string, string>();
// Highest tier threshold already alerted per session. highestTierCrossed is a
// level check, not a crossing check, so without this a session parked above a
// tier re-raises every tick. Cleared alongside the notification whenever the
// alert is invalidated (below lowest tier, compaction, session ended).
const alertedTierBySession = new Map<string, number>();

interface LatestCompaction {
  id: string;
  session_id: string;
  compacted_at: string | null;
}

/** Window sizes we know by name, largest-family-first. */
const KNOWN_WINDOWS: { match: (m: string) => boolean; size: number }[] = [
  // Claude large-context families. Opus 4.x, Opus 5, Fable, and Mythos all ship
  // a 1M window in this setup. Matched by family rather than exact version so a
  // point release does not silently fall through.
  { match: (m) => /^claude-(opus|fable|mythos)-\d/.test(m), size: 1_000_000 },
  { match: (m) => /^claude-(sonnet|haiku)-\d/.test(m), size: 200_000 },
  { match: (m) => m.startsWith('claude-3'), size: 200_000 },
  { match: (m) => /^gpt-5/.test(m), size: 400_000 },
  { match: (m) => m.includes('gpt-4o') || m.includes('gpt-4'), size: 128_000 },
  { match: (m) => m.includes('o3') || m.includes('o4'), size: 200_000 },
];

/**
 * Round an observed token count up to a plausible window size.
 *
 * Used when the model name is unrecognized. A session that has actually held N
 * tokens proves its window is at least N, so the ceiling is the next standard
 * size above the high-water mark. Erring high only delays an alert; erring low
 * would fire at a percentage that is not real.
 */
const WINDOW_LADDER = [128_000, 200_000, 400_000, 1_000_000, 2_000_000];

function inferWindowFromObserved(tokens: number): number | null {
  // Below the smallest rung there is nothing to infer from — a session that has
  // only ever held a few thousand tokens tells us nothing about its ceiling.
  if (tokens <= 0) return null;
  for (const rung of WINDOW_LADDER) {
    if (tokens <= rung) return rung;
  }
  return null;
}

/**
 * Resolve the context window for a session.
 *
 * Two sources, in order:
 *
 * 1. The model name, matched by family. This is exact when we know the family.
 * 2. The session's own observed peak, when the name is unrecognized.
 *
 * The second exists because the name alone is not always sufficient. Claude
 * Code reports `claude-opus-5` for both the standard and the 1M-context
 * variant — the `[1m]` suffix the UI shows never reaches the transcript — so a
 * name-only table cannot distinguish them. It also means a model released after
 * this code was written still gets alerts instead of silently going dark, which
 * is the failure this function had for every Opus 5 and Fable session.
 *
 * Whichever source wins, the result is never below the observed peak: a
 * session cannot be at 130% of its own window.
 */
export function getContextWindowSize(model: string | null, observedTokens = 0): number | null {
  const named = model ? KNOWN_WINDOWS.find((w) => w.match(model))?.size ?? null : null;
  const inferred = inferWindowFromObserved(observedTokens);

  if (named === null) return inferred;
  // A known family whose observed usage exceeds the table is a stale table —
  // trust the session over the constant rather than reporting >100%.
  if (inferred !== null && inferred > named) return inferred;
  return named;
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return m === Math.floor(m) ? `${m}M` : `${m.toFixed(2)}M`;
  }
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(n);
}

function highestTierCrossed(ratio: number, tiers: Tier[]): Tier | null {
  // Iterate from highest threshold down — first match wins.
  for (let i = tiers.length - 1; i >= 0; i--) {
    if (ratio >= tiers[i].threshold) return tiers[i];
  }
  return null;
}

async function getSetting(key: string): Promise<string | null> {
  try {
    const rows = await query<{ value: string }>('SELECT value FROM settings WHERE key = $1', [key]);
    return rows[0]?.value ?? null;
  } catch {
    return null;
  }
}

async function getBooleanSetting(key: string, fallback: boolean): Promise<boolean> {
  const raw = await getSetting(key);
  if (raw == null) return fallback;
  return raw === 'true' || raw === '1';
}

function notificationId(sessionId: string): string {
  return `session.context.${sessionId}`;
}

function metaString(meta: Record<string, unknown> | undefined, key: string): string | null {
  const value = meta?.[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function isNewCompactionForExistingAlert(
  latest: LatestCompaction | undefined,
  existing: ReturnType<typeof getNotification> | undefined
): boolean {
  if (!latest || !existing) return false;

  const existingCompactionId = metaString(existing.meta, 'latest_compaction_id');
  if (existingCompactionId) return existingCompactionId !== latest.id;

  // Alerts created before this metadata existed can still be invalidated by a
  // compaction that happened after the alert was first raised.
  if (!latest.compacted_at) return false;
  const compactedAt = Date.parse(latest.compacted_at);
  const alertCreatedAt = Date.parse(existing.created_at);
  return Number.isFinite(compactedAt) && Number.isFinite(alertCreatedAt) && compactedAt > alertCreatedAt;
}

async function getLatestCompactions(sessionIds: string[]): Promise<Map<string, LatestCompaction>> {
  if (sessionIds.length === 0) return new Map();

  const rows = await query<LatestCompaction>(
    `SELECT DISTINCT ON (session_id)
        id::text AS id,
        session_id::text AS session_id,
        COALESCE(event_at, created_at)::text AS compacted_at
      FROM session_compactions
      WHERE session_id = ANY($1::text[])
      ORDER BY session_id, COALESCE(event_at, created_at) DESC, created_at DESC`,
    [sessionIds]
  );

  return new Map(rows.map((row) => [row.session_id, row]));
}

async function tick(): Promise<void> {
  const enabled = await getBooleanSetting('session.context.watch.enabled', true);
  if (!enabled) return;

  const tiers = parseTiers(await getSetting('session.context.warn.tiers'));

  let sessions: Awaited<ReturnType<typeof getCachedActiveSessions>>;
  try {
    sessions = await getCachedActiveSessions({ status: 'active' });
  } catch (err) {
    log.warn({ err }, 'failed to load active sessions');
    return;
  }

  const liveIds = new Set<string>();
  const activeSessionIds = new Set<string>();
  let latestCompactions = new Map<string, LatestCompaction>();
  try {
    latestCompactions = await getLatestCompactions(sessions.map((s) => s.id));
  } catch (err) {
    log.warn({ err }, 'failed to load latest session compactions');
  }

  for (const s of sessions) {
    activeSessionIds.add(s.id);
    const tokens = s.context_window_tokens ? parseInt(s.context_window_tokens, 10) : null;
    const max = getContextWindowSize(s.model, tokens ?? 0);
    if (!tokens || !max || tokens <= 0) continue;

    const ratio = tokens / max;
    const tier = highestTierCrossed(ratio, tiers);
    const id = notificationId(s.id);
    const latestCompaction = latestCompactions.get(s.id);
    const latestCompactionId = latestCompaction?.id ?? null;

    if (!tier) {
      // Below lowest tier — clear any stale notification (e.g. after compact)
      clearNotification(id);
      suppressedCompactionBySession.delete(s.id);
      alertedTierBySession.delete(s.id);
      continue;
    }

    // Escalation: if already dismissed at a lower tier, clear so a fresh raise
    // surfaces the new (higher) severity. Dismiss on the same or higher tier
    // stays silent.
    const existing = getNotification(id);
    if (isNewCompactionForExistingAlert(latestCompaction, existing)) {
      clearNotification(id);
      alertedTierBySession.delete(s.id);
      if (latestCompactionId) {
        suppressedCompactionBySession.set(s.id, latestCompactionId);
      }
      continue;
    }

    const suppressedCompactionId = suppressedCompactionBySession.get(s.id);
    if (latestCompactionId && suppressedCompactionId) {
      if (suppressedCompactionId !== latestCompactionId) {
        suppressedCompactionBySession.set(s.id, latestCompactionId);
      }
      continue;
    }

    liveIds.add(id);

    if (existing?.dismissed) {
      // A missing dismissed tier must not read as 0 — that would make every
      // tier "higher than" the dismissal and clear it on the very next tick,
      // defeating the dismiss entirely. Absent an anchor, assume the dismissal
      // was for the current tier and stay silent.
      const rawDismissedTier = Number(existing.dismissed_meta?.tier);
      const dismissedTier = Number.isFinite(rawDismissedTier) ? rawDismissedTier : tier.threshold;
      if (tier.threshold > dismissedTier) {
        clearNotification(id);
      } else {
        // Same or lower tier and already dismissed — nothing to surface.
        continue;
      }
    }

    // Only raise on an actual tier crossing. Re-raising the same tier every
    // tick is what produced repeat desktop notifications for a session parked
    // between thresholds (e.g. sitting at 66% against a 50% tier).
    const alertedTier = alertedTierBySession.get(s.id);
    if (alertedTier !== undefined && tier.threshold <= alertedTier) continue;
    alertedTierBySession.set(s.id, tier.threshold);

    const label = s.nickname ? `${s.nickname}` : s.id.slice(0, 8);
    const pct = Math.round(ratio * 100);

    // The title must stay stable for a given (session, tier). raiseNotification
    // emits a 'raised' delta whenever the title changes, and the UI toasts (and
    // fires an OS notification) for any notification missing from its seen
    // cache. Embedding the live percentage here meant every tick that moved the
    // number re-notified a session the user had already dismissed — once a
    // minute, indefinitely. The moving figures live in the body instead.
    raiseNotification({
      id,
      kind: 'session.context',
      severity: tier.severity,
      // The tier is the alert condition — token drift within a tier is not
      // news, so the title is free to change without re-notifying.
      alert_key: `tier:${tier.threshold}`,
      title: `${label}: context past ${tier.label}`,
      body: `Context at ${pct}% (${formatTokens(tokens)} of ${formatTokens(max)}). Consider compacting the session (/compact) or starting a follow-up to avoid a runaway context window.`,
      dismissible: true,
      meta: {
        session_id: s.id,
        nickname: s.nickname,
        tokens,
        max_tokens: max,
        ratio,
        tier: tier.threshold,
        tier_label: tier.label,
        model: s.model,
        latest_compaction_id: latestCompactionId,
        latest_compaction_at: latestCompaction?.compacted_at ?? null,
      },
    });
  }

  // Clear notifications for sessions that are no longer active (ended, cleared, etc.)
  for (const n of listNotifications({ includeDismissed: true })) {
    if (n.kind !== 'session.context') continue;
    if (!liveIds.has(n.id)) {
      clearNotification(n.id);
    }
  }

  for (const sessionId of suppressedCompactionBySession.keys()) {
    if (!activeSessionIds.has(sessionId)) {
      suppressedCompactionBySession.delete(sessionId);
    }
  }

  for (const sessionId of alertedTierBySession.keys()) {
    if (!activeSessionIds.has(sessionId)) {
      alertedTierBySession.delete(sessionId);
    }
  }
}

export function startSessionContextWatcher(): void {
  if (interval) return;
  void tick();
  interval = setInterval(() => void tick(), CHECK_INTERVAL_MS);
  log.info({ interval_ms: CHECK_INTERVAL_MS }, 'session context watcher started');
}

export function stopSessionContextWatcher(): void {
  if (interval) {
    clearInterval(interval);
    interval = null;
    log.info('session context watcher stopped');
  }
}

export async function __runSessionContextWatcherTickForTest(): Promise<void> {
  await tick();
}

export function __resetSessionContextWatcherStateForTest(): void {
  suppressedCompactionBySession.clear();
  alertedTierBySession.clear();
}
