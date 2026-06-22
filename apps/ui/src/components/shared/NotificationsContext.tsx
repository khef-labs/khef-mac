import { createContext } from 'preact'
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'preact/hooks'
import type { ComponentChildren } from 'preact'
import {
  getNotifications,
  dismissNotification,
  type Notification,
  type NotificationChangeDelta,
  type NotificationSeverity,
} from '../../lib/api'
import { subscribe as sseSubscribe } from '../../lib/sseClient'
import { fireDesktopNotification } from '../../lib/desktopNotifications'

/**
 * Composite key for the toast-seen cache. Keying on `${id}:${revision}` instead
 * of just `id` means a resurfaced notification (same stable id, bumped
 * revision — e.g. failed → completed for the same triggered job) toasts again
 * because the composite key isn't in the seen set yet.
 *
 * Belt-and-braces for the SSE-delta path: even when the explicit 'resurfaced'
 * delta is missed (backgrounded tab, network reconnect, etc.), the revision
 * change forces re-toasting on the next reconciliation.
 */
export function seenKey(n: Notification): string {
  return `${n.id}:${n.revision ?? 0}`
}

/**
 * Strip every cached seen-key for a stable id. Used when an id is fully gone
 * (cleared) or has been resurfaced — in both cases the old composite key is
 * no longer meaningful and would either be stale or block re-toasting.
 */
export function forgetSeenId(seen: Set<string>, id: string): void {
  const prefix = `${id}:`
  for (const key of seen) {
    if (key === id || key.startsWith(prefix)) seen.delete(key)
  }
}

const BACKSTOP_POLL_MS = 120_000

// 'success' ranks above 'info' so it toasts on arrival, but below 'warning' so
// failures keep priority in top-severity calculations (badge color, header
// emphasis). 'info' stays at rank 0 — silent updates to the bell only.
export const NOTIFICATION_SEVERITY_RANK: Record<NotificationSeverity, number> = {
  info: 0,
  success: 1,
  warning: 2,
  error: 3,
}

const TOAST_LIFETIME_MS: Record<NotificationSeverity, number> = {
  info: 0,
  success: 3500,
  warning: 4500,
  error: 8000,
}

export interface ToastEntry {
  notif: Notification
  expiresAt: number
}

interface NotificationsValue {
  notifications: Notification[]
  toasts: ToastEntry[]
  total: number
  topSeverity: NotificationSeverity | null
  dismiss: (id: string) => Promise<void>
  dismissGroup: (kind: string) => Promise<void>
  dismissAll: () => Promise<void>
  dismissToast: (id: string) => void
}

const NotificationsCtx = createContext<NotificationsValue | null>(null)

function highestSeverity(list: Notification[]): NotificationSeverity | null {
  let max: NotificationSeverity | null = null
  for (const n of list) {
    if (max === null || NOTIFICATION_SEVERITY_RANK[n.severity] > NOTIFICATION_SEVERITY_RANK[max]) {
      max = n.severity
    }
  }
  return max
}

export function NotificationsProvider({ children }: { children: ComponentChildren }) {
  const [notifications, setNotifications] = useState<Notification[]>([])
  const [toasts, setToasts] = useState<ToastEntry[]>([])
  const seenRef = useRef<Set<string>>(new Set())
  const seededRef = useRef(false)

  const load = useCallback(async () => {
    try {
      const res = await getNotifications()
      const incoming = res.notifications

      if (seededRef.current) {
        const nextToasts: ToastEntry[] = []
        const now = Date.now()
        for (const n of incoming) {
          // Only act on notifications not yet seen at this id:revision. After the
          // seed (seededRef), a newly-unseen key means a genuinely new 'raised'
          // or 'resurfaced' notification — never a 'cleared' one (gone from the
          // list) or an already-seen 'dismissed' one. This is exactly the set
          // that should toast AND mirror to the OS.
          if (seenRef.current.has(seenKey(n))) continue
          if (NOTIFICATION_SEVERITY_RANK[n.severity] >= NOTIFICATION_SEVERITY_RANK.success) {
            nextToasts.push({ notif: n, expiresAt: now + TOAST_LIFETIME_MS[n.severity] })
          }
          // OS mirror, gated on master + per-kind setting + permission inside the
          // helper. Independent of the toast severity threshold — the desktop
          // gate is by kind, not severity. Never fires pre-seed (this block is
          // seededRef-guarded), so initial hydration raises zero OS notifications.
          fireDesktopNotification(n)
        }
        if (nextToasts.length > 0) {
          setToasts((prev) => [...prev, ...nextToasts])
        }
      }
      seenRef.current = new Set(incoming.map(seenKey))
      seededRef.current = true
      setNotifications(incoming)
    } catch {
      // Silently fail — never block the UI on notification fetch errors
    }
  }, [])

  useEffect(() => {
    void load()
    const timer = setInterval(() => void load(), BACKSTOP_POLL_MS)
    const unsubscribe = sseSubscribe(['notifications'], (_room, raw) => {
      // The 'cleared' and 'resurfaced' deltas need explicit seenRef pruning —
      // otherwise the composite key from a previous raise stays in the cache
      // and the next `load()` skips toasting the resurfaced/replacement
      // notification. Other deltas ('raised', 'dismissed') don't need pruning
      // because either the id is new (no key yet) or the revision changes
      // (different composite key on its own).
      const delta = raw as NotificationChangeDelta | undefined
      if (delta && typeof delta.id === 'string' &&
          (delta.reason === 'cleared' || delta.reason === 'resurfaced')) {
        forgetSeenId(seenRef.current, delta.id)
      }
      void load()
    })
    return () => {
      clearInterval(timer)
      unsubscribe()
    }
  }, [load])

  useEffect(() => {
    if (toasts.length === 0) return
    const earliest = toasts.reduce(
      (min, t) => (t.expiresAt < min ? t.expiresAt : min),
      Number.POSITIVE_INFINITY
    )
    const wait = Math.max(0, earliest - Date.now())
    const timer = setTimeout(() => {
      const now = Date.now()
      setToasts((prev) => prev.filter((t) => t.expiresAt > now))
    }, wait + 50)
    return () => clearTimeout(timer)
  }, [toasts])

  const dismiss = useCallback(async (id: string) => {
    setNotifications((prev) => prev.filter((n) => n.id !== id))
    forgetSeenId(seenRef.current, id)
    try {
      await dismissNotification(id)
    } catch {
      /* reconciled on next poll */
    }
  }, [])

  const dismissGroup = useCallback(
    async (kind: string) => {
      const ids = notifications.filter((n) => n.kind === kind).map((n) => n.id)
      setNotifications((prev) => prev.filter((n) => n.kind !== kind))
      for (const id of ids) forgetSeenId(seenRef.current, id)
      await Promise.all(
        ids.map((id) =>
          dismissNotification(id).catch(() => {
            /* reconciled on next poll */
          })
        )
      )
    },
    [notifications]
  )

  const dismissAll = useCallback(async () => {
    const ids = notifications.map((n) => n.id)
    setNotifications([])
    for (const id of ids) forgetSeenId(seenRef.current, id)
    await Promise.all(
      ids.map((id) =>
        dismissNotification(id).catch(() => {
          /* reconciled on next poll */
        })
      )
    )
  }, [notifications])

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.notif.id !== id))
  }, [])

  const value = useMemo<NotificationsValue>(
    () => ({
      notifications,
      toasts,
      total: notifications.length,
      topSeverity: highestSeverity(notifications),
      dismiss,
      dismissGroup,
      dismissAll,
      dismissToast,
    }),
    [notifications, toasts, dismiss, dismissGroup, dismissAll, dismissToast]
  )

  return <NotificationsCtx.Provider value={value}>{children}</NotificationsCtx.Provider>
}

export function useNotifications(): NotificationsValue {
  const ctx = useContext(NotificationsCtx)
  if (!ctx) {
    // Allow consumers outside the provider (e.g., in tests) to no-op gracefully.
    return {
      notifications: [],
      toasts: [],
      total: 0,
      topSeverity: null,
      dismiss: async () => {},
      dismissGroup: async () => {},
      dismissAll: async () => {},
      dismissToast: () => {},
    }
  }
  return ctx
}
