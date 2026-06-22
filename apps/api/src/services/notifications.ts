import { logger } from '../lib/logger';
import { publishToRoom } from './session-events';

const log = logger.child({ component: 'notifications' });

const ROOM = 'notifications';

export type NotificationChangeReason = 'raised' | 'resurfaced' | 'cleared' | 'dismissed';

export interface NotificationChangeDelta {
  type: 'notifications.changed';
  reason: NotificationChangeReason;
  id: string;
  /** Present on 'raised' and 'resurfaced' so the UI can key its toast-seen
   *  cache on `${id}:${revision}` and re-toast a resurfaced notification. */
  revision?: number;
}

function notifyChange(reason: NotificationChangeReason, id: string, revision?: number): void {
  const delta: NotificationChangeDelta = { type: 'notifications.changed', reason, id };
  if (revision !== undefined) delta.revision = revision;
  // Fire-and-forget; publishToRoom already swallows errors and logs.
  void publishToRoom(ROOM, delta);
}

export type NotificationSeverity = 'info' | 'success' | 'warning' | 'error';

export interface Notification {
  id: string;
  kind: string;
  severity: NotificationSeverity;
  title: string;
  body?: string;
  dismissible: boolean;
  created_at: string;
  updated_at: string;
  dismissed: boolean;
  /** Monotonic counter incremented every time `raiseNotification` is called
   *  with `resurface: true` for an existing id. Starts at 1 on first raise.
   *  Producers can use it as part of their toast identity so the same logical
   *  notification (stable id) can re-toast on a meaningful state change
   *  (e.g. failed → completed). */
  revision: number;
  meta?: Record<string, unknown>;
  /** Snapshot of `meta` captured at the moment the notification was dismissed.
   *  Producers can use this as an anchor (e.g. RSS at dismiss time) to decide
   *  whether to escalate. */
  dismissed_meta?: Record<string, unknown>;
}

export interface RaiseInput {
  id: string;
  kind: string;
  severity?: NotificationSeverity;
  title: string;
  body?: string;
  dismissible?: boolean;
  meta?: Record<string, unknown>;
  /** When true on a re-raise of an existing id: clears `dismissed`, bumps
   *  `revision`, and always emits a `'resurfaced'` SSE event even if visible
   *  fields are unchanged. The UI uses the `resurfaced` reason to prune its
   *  toast-seen cache so the resurfaced notification can re-toast.
   *
   *  On the first raise (no existing notification with this id) the flag is
   *  a no-op — initial raises always emit `'raised'` and start `revision` at 1.
   */
  resurface?: boolean;
}

const store = new Map<string, Notification>();

export function raiseNotification(input: RaiseInput): Notification {
  const existing = store.get(input.id);
  const now = new Date().toISOString();

  // Resurface only matters when there's already a stored notification with
  // this id — first raises start fresh at revision 1 and emit 'raised'.
  const isResurface = !!(existing && input.resurface);

  const next: Notification = {
    id: input.id,
    kind: input.kind,
    severity: input.severity ?? 'info',
    title: input.title,
    body: input.body,
    dismissible: input.dismissible ?? true,
    meta: input.meta,
    created_at: existing?.created_at ?? now,
    updated_at: now,
    // Default behaviour: preserve `dismissed` on a plain re-raise (producers
    // must explicitly opt into `resurface: true` to clear it). Resurface
    // forces dismissed back to false so the bell badge counts it again.
    dismissed: isResurface ? false : (existing?.dismissed ?? false),
    revision: existing ? (isResurface ? existing.revision + 1 : existing.revision) : 1,
    // Drop the dismissed_meta anchor on resurface — the previous dismissal
    // is no longer the relevant state.
    dismissed_meta: isResurface ? undefined : existing?.dismissed_meta,
  };
  store.set(input.id, next);

  if (isResurface) {
    // Always emit on resurface so the UI can prune its toast-seen cache for
    // this id even when nothing visible changed.
    notifyChange('resurfaced', next.id, next.revision);
  } else if (
    !existing ||
    existing.title !== next.title ||
    existing.body !== next.body ||
    existing.severity !== next.severity ||
    existing.dismissed !== next.dismissed
  ) {
    // Only emit on plain re-raise when something visible changed — identical
    // re-raises would otherwise spam the bus.
    notifyChange('raised', next.id, next.revision);
  }
  return next;
}

export function clearNotification(id: string): boolean {
  const existed = store.delete(id);
  if (existed) {
    log.debug({ id }, 'notification cleared');
    notifyChange('cleared', id);
  }
  return existed;
}

export function dismissNotification(id: string): Notification | null {
  const existing = store.get(id);
  if (!existing) return null;
  if (!existing.dismissible) return existing;
  const updated: Notification = {
    ...existing,
    dismissed: true,
    updated_at: new Date().toISOString(),
    // Snapshot current meta so producers have an anchor for escalation logic.
    dismissed_meta: existing.meta ? { ...existing.meta } : undefined,
  };
  store.set(id, updated);
  notifyChange('dismissed', id);
  return updated;
}

export function listNotifications(options: { includeDismissed?: boolean } = {}): Notification[] {
  const all = [...store.values()];
  const filtered = options.includeDismissed ? all : all.filter((n) => !n.dismissed);
  return filtered.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
}

export function getNotification(id: string): Notification | undefined {
  return store.get(id);
}
