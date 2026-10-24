import { DEFAULT_PING_QUIET_HOURS, type PingQuietHours } from '../../src/services/keepalive-policy';
export { DEFAULT_PING_QUIET_HOURS, isPingAfterCutoff, type PingQuietHours } from '../../src/services/keepalive-policy';

export interface ActiveSessionTarget {
  id: string;
  status: string;
  file_path?: string | null;
  nickname?: string | null;
  assistant?: { handle?: string | null } | null;
  project?: { handle?: string | null } | null;
}

export interface PingTargets {
  include: string[];
  exclude: string[];
  quiet_hours: PingQuietHours;
}

function minuteOfDay(value: string): number {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
    throw new Error('Ping quiet hours must use HH:MM 24-hour times');
  }
  return Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
}

function parseQuietHours(value: unknown): PingQuietHours {
  if (value === undefined) return { ...DEFAULT_PING_QUIET_HOURS };
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Ping quiet_hours must be an object');
  }
  const input = value as Record<string, unknown>;
  // Accept old schedule inputs with an end time, but daily activation now
  // begins with the first human prompt instead of at that fixed time.
  const unknown = Object.keys(input).filter((key) => !['enabled', 'start', 'end', 'timezone'].includes(key));
  if (unknown.length) throw new Error(`Unknown ping quiet_hours fields: ${unknown.join(', ')}`);
  const quiet = { ...DEFAULT_PING_QUIET_HOURS, ...input };
  if (typeof quiet.enabled !== 'boolean' || typeof quiet.start !== 'string' ||
      typeof quiet.timezone !== 'string') {
    throw new Error('Ping quiet_hours requires enabled, start, and timezone values');
  }
  minuteOfDay(quiet.start);
  if (input.end !== undefined && typeof input.end !== 'string') throw new Error('Ping quiet hours end must be HH:MM');
  if (typeof input.end === 'string') minuteOfDay(input.end);
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: quiet.timezone });
  } catch {
    throw new Error(`Invalid ping quiet hours timezone: ${quiet.timezone}`);
  }
  return { enabled: quiet.enabled, start: quiet.start, timezone: quiet.timezone };
}

function validateSelector(selector: string): void {
  if (selector === 'all') return;
  if (!/^(session|name|project|assistant):[^:]+$/.test(selector)) {
    throw new Error(`Invalid ping target selector: ${selector}`);
  }
}

export function parsePingTargets(input: string): PingTargets {
  if (!input.trim() || input.trim() === 'ping') {
    return { include: ['all'], exclude: [], quiet_hours: { ...DEFAULT_PING_QUIET_HOURS } };
  }
  const parsed: unknown = JSON.parse(input);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Ping targets must be a JSON object');
  }
  const value = parsed as Record<string, unknown>;
  const unknown = Object.keys(value).filter((key) => !['include', 'exclude', 'quiet_hours'].includes(key));
  if (unknown.length > 0) throw new Error(`Unknown ping target fields: ${unknown.join(', ')}`);
  const include = value.include ?? ['all'];
  const exclude = value.exclude ?? [];
  if (!Array.isArray(include) || include.some((entry) => typeof entry !== 'string') ||
      !Array.isArray(exclude) || exclude.some((entry) => typeof entry !== 'string')) {
    throw new Error('Ping targets include and exclude must be string arrays');
  }
  for (const selector of [...include, ...exclude]) validateSelector(selector);
  return { include, exclude, quiet_hours: parseQuietHours(value.quiet_hours) };
}

function matches(session: ActiveSessionTarget, selector: string): boolean {
  if (selector === 'all') return true;
  const separator = selector.indexOf(':');
  const kind = selector.slice(0, separator);
  const value = selector.slice(separator + 1).toLowerCase();
  switch (kind) {
    case 'session': return session.id.toLowerCase() === value;
    case 'name': return session.nickname?.toLowerCase() === value;
    case 'project': return session.project?.handle?.toLowerCase() === value;
    case 'assistant': return session.assistant?.handle?.toLowerCase() === value;
    default: return false;
  }
}

export function selectPingRecipients(sessions: ActiveSessionTarget[], targets: PingTargets): string[] {
  return [...new Set(sessions
    .filter((session) => pingSelectionSkipReason(session, targets) === null)
    .map((session) => session.id))];
}

export function pingSelectionSkipReason(session: ActiveSessionTarget, targets: PingTargets): 'inactive' | 'not_included' | 'excluded' | null {
  if (session.status !== 'active' || !session.id) return 'inactive';
  if (!targets.include.some((selector) => matches(session, selector))) return 'not_included';
  if (targets.exclude.some((selector) => matches(session, selector))) return 'excluded';
  return null;
}
