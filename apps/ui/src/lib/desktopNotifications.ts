/**
 * Desktop (OS-level) notification mirror — auto-summarize v2 Phase 2.
 *
 * Mirrors in-app bell notifications to native OS notifications via the browser
 * Notification API. One code path covers Chrome (a khef tab open, even
 * backgrounded) AND the desktop app (Electron renders `new Notification(...)`
 * as a native macOS notification). No backend push infra, no service worker.
 *
 * Gating is permission-only: if the browser has granted Notification permission,
 * every in-app bell notification is mirrored to the OS. There is intentionally
 * NO khef-side master toggle and NO per-kind switches — the browser's own
 * site-permission is the single control. Per-kind toggles don't scale (a user
 * adding their own triggers gets new kinds with no switch), and a master toggle
 * duplicates the browser permission. Granting permission is the opt-in.
 *
 * This module is dumb plumbing: decide-and-fire. The "never on hydration /
 * never on cleared|dismissed / dedupe on id:revision" policy lives in the caller
 * (NotificationsProvider), which owns the seed guard and the seen-cache.
 */

import type { Notification as KhefNotification } from './api'

/** Whether the browser exposes the Notification API at all. */
export function desktopNotificationsSupported(): boolean {
  return typeof window !== 'undefined' && 'Notification' in window
}

/** Current OS permission state, or 'unsupported' when the API is absent. */
export function desktopPermission(): NotificationPermission | 'unsupported' {
  if (!desktopNotificationsSupported()) return 'unsupported'
  return Notification.permission
}

/**
 * Request OS notification permission. Must be called from a user gesture (e.g.
 * the settings "Enable" button). Returns the resulting permission, or
 * 'unsupported' when the API is missing. Never throws.
 */
export async function requestDesktopPermission(): Promise<NotificationPermission | 'unsupported'> {
  if (!desktopNotificationsSupported()) return 'unsupported'
  try {
    return await Notification.requestPermission()
  } catch {
    // Older browsers used a callback form; treat any failure as the current
    // (likely 'default') state rather than throwing.
    return Notification.permission
  }
}

/**
 * Is the OS mirror allowed to fire right now? True iff the API exists and the
 * browser has granted Notification permission. No khef-side gating.
 */
export function desktopMirrorAllowed(): boolean {
  return desktopPermission() === 'granted'
}

/**
 * Fire a native OS notification mirroring an in-app bell notification. The
 * caller is responsible for the seed-guard, the cleared/dismissed exclusion,
 * and id:revision dedupe; this only re-checks the permission gate and fires.
 * Best-effort: any failure is swallowed (the in-app bell already showed).
 *
 * Clicking the OS notification focuses the khef window/tab.
 */
export function fireDesktopNotification(n: KhefNotification): void {
  if (!desktopMirrorAllowed()) return
  try {
    const osNotif = new Notification(n.title, {
      body: n.body || undefined,
      // Stable tag collapses re-fires of the same logical notification in the
      // OS tray; the id:revision dedupe in the caller already prevents repeats,
      // this is belt-and-braces for OS-side coalescing.
      tag: n.id,
      // Keep the banner on screen until the user dismisses it instead of
      // auto-hiding after a few seconds — these are "act on this" advisories,
      // easy to miss as a transient toast. (Chrome honors requireInteraction on
      // desktop; some platforms ignore it, in which case it degrades to a normal
      // banner.)
      requireInteraction: true,
    } as NotificationOptions)
    osNotif.onclick = () => {
      try {
        window.focus()
      } catch {
        /* focus may be blocked; nothing else to do */
      }
      osNotif.close()
    }
  } catch {
    // new Notification can throw if permission was revoked between the gate
    // check and the call, or in restricted contexts. In-app bell is unaffected.
  }
}
