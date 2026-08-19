/**
 * Session file watcher.
 * Watches Claude Code and Codex CLI session JSONL files and triggers
 * per-file sync on fs change events. Runs alongside the polled syncer
 * in phase 1 — emits deltas to the logger only (no Redis publish yet).
 */

import * as fs from 'fs';
import chokidar, { type FSWatcher } from 'chokidar';
import { workerLogger } from '../lib/logger';
import { querySingle } from '../db/client';
import {
  SESSION_PATHS,
  syncOneSessionFile,
  loadSessionProjectMap,
} from './session-sync';
import {
  publishSessionDelta,
  roomForSession,
  ROOM_SESSIONS_ACTIVE,
  type SessionDelta,
} from './session-events';

const DEFAULT_ACTIVE_WINDOW_DAYS = 7;

async function loadActiveWindowDays(): Promise<number> {
  const row = await querySingle<{ value: string }>(
    `SELECT value FROM settings WHERE key = 'sessions.watcherActiveWindowDays'`
  );
  const parsed = row ? Number(row.value) : NaN;
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_ACTIVE_WINDOW_DAYS;
  return parsed;
}

const log = workerLogger.child({ component: 'session-watcher' });

const PROJECT_MAP_REFRESH_MS = 60_000;

// Per-file adaptive debounce. A continuously-written session (the user typing)
// fires fs change events every few seconds; an expensive sync (a large session
// can cost ~20s) must not re-run back-to-back or it saturates the machine
// (DBG-002). We coalesce bursts with a trailing debounce whose window scales
// with the previous sync cost for that file: cheap sessions stay near-realtime,
// expensive ones cool down for minutes' worth of edits in a single pass.
export const MIN_DEBOUNCE_MS = 5_000;

/**
 * Trailing-debounce window (ms) for a file given its last sync cost (ms).
 * Pure so it can be unit tested: cheap sessions clamp to MIN_DEBOUNCE_MS,
 * expensive ones get 2x their last cost so a burst of edits coalesces into one
 * pass. `lastSyncMs` of 0 (never synced) yields the floor.
 */
export function debounceDelay(lastSyncMs: number): number {
  return Math.max(MIN_DEBOUNCE_MS, 2 * lastSyncMs);
}

/** Trailing-debounce window for a file, derived from its last sync cost. */
function debounceDelayForFile(filePath: string): number {
  return debounceDelay(lastSyncCost.get(filePath) ?? 0);
}

/**
 * Decide what an incoming fs event should do given the current per-file state.
 * Pure so the coalescing behavior can be unit tested without chokidar or a DB:
 *
 * - `coalesce`: a trailing timer is already armed — do nothing, so the
 *   first-armed timer fires and staleness is bounded by one window. (Re-arming
 *   on every event would postpone the sync forever under sustained writes.)
 * - `arm`: a sync is in flight — arm one trailing timer so events landing during
 *   the sync are picked up one window later.
 * - `sync`: file is idle — sync immediately (first event is near-realtime).
 */
export function scheduleAction(
  isPending: boolean,
  isInflight: boolean
): 'coalesce' | 'arm' | 'sync' {
  if (isPending) return 'coalesce';
  if (isInflight) return 'arm';
  return 'sync';
}

let watcher: FSWatcher | null = null;
let projectMap: Map<string, string> = new Map();
let projectMapRefreshAt = 0;
let inflight = new Set<string>();
let pending = new Map<string, NodeJS.Timeout>();
// Wall-clock cost (parse + upsert) of the most recent completed sync per file,
// used to size the trailing debounce. Cleared when a file is removed.
let lastSyncCost = new Map<string, number>();

async function getProjectMap(): Promise<Map<string, string>> {
  const now = Date.now();
  if (now - projectMapRefreshAt > PROJECT_MAP_REFRESH_MS) {
    projectMap = await loadSessionProjectMap();
    projectMapRefreshAt = now;
  }
  return projectMap;
}

async function handleChange(filePath: string, event: 'add' | 'change'): Promise<void> {
  const action = scheduleAction(pending.has(filePath), inflight.has(filePath));

  // A trailing timer is already armed — coalesce this event into it (no re-arm),
  // so the first-armed timer fires and staleness stays bounded by one window.
  if (action === 'coalesce') return;

  // A sync is in flight — arm one trailing timer so the events that land during
  // the sync get picked up one window after it started. Sized by the last sync
  // cost, so cheap sessions stay near-realtime.
  if (action === 'arm') {
    const delayMs = debounceDelayForFile(filePath);
    pending.set(
      filePath,
      setTimeout(() => {
        pending.delete(filePath);
        handleChange(filePath, 'change').catch(() => {});
      }, delayMs)
    );
    return;
  }

  inflight.add(filePath);
  const fsEventAt = Date.now();
  try {
    const map = await getProjectMap();
    const result = await syncOneSessionFile(filePath, map);
    if (!result) return;

    const latencyMs = Date.now() - fsEventAt;

    // Remember this file's sync cost so the next burst debounces proportionally.
    if (!result.skipped) {
      lastSyncCost.set(filePath, result.parseMs + result.upsertMs);
    }

    if (result.skipped) {
      log.debug({ filePath, event, latencyMs }, 'watcher skipped (unchanged)');
      return;
    }

    log.info(
      {
        filePath,
        event,
        isNew: result.isNew,
        messageDelta: result.messageDelta,
        tokenInputDelta: result.tokenInputDelta,
        tokenOutputDelta: result.tokenOutputDelta,
        chunksWritten: result.chunksWritten,
        parseMs: result.parseMs,
        upsertMs: result.upsertMs,
        latencyMs,
        nextDebounceMs: debounceDelayForFile(filePath),
      },
      'watcher synced session'
    );

    const now = new Date().toISOString();
    if (result.isNew) {
      const created: SessionDelta = {
        type: 'session.created',
        session_id: result.sessionId,
        project_id: result.projectId,
        started_at: result.startedAt,
      };
      await publishSessionDelta(ROOM_SESSIONS_ACTIVE, created);
    }
    if (result.messageDelta > 0 || result.tokenInputDelta > 0 || result.tokenOutputDelta > 0) {
      const updated: SessionDelta = {
        type: 'session.updated',
        session_id: result.sessionId,
        message_count: result.messageCount,
        usage_delta: {
          input: result.tokenInputDelta,
          output: result.tokenOutputDelta,
          model: result.model,
        },
        at: now,
      };
      await publishSessionDelta(roomForSession(result.sessionId), updated);
      await publishSessionDelta(ROOM_SESSIONS_ACTIVE, updated);
    }
  } catch (err) {
    log.error({ err, filePath, event }, 'watcher sync failed');
  } finally {
    inflight.delete(filePath);
    // Any events that arrived while this sync ran were coalesced into a pending
    // trailing timer (armed in the guard above). Leave it to fire on its own —
    // re-firing immediately here is what caused the back-to-back re-sync storm.
  }
}

export async function startSessionWatcher(): Promise<void> {
  if (watcher) return;

  const basePaths = Object.values(SESSION_PATHS)
    .map((c) => c.basePath)
    .filter((p) => fs.existsSync(p));

  if (basePaths.length === 0) {
    log.warn('No session base paths exist — watcher not started');
    return;
  }

  // Skip files that haven't been touched recently — active sessions only.
  // Without this, chokidar opens an fd per file and exhausts the process
  // limit on histories with thousands of old .jsonl sessions.
  const activeWindowDays = await loadActiveWindowDays();
  const activeCutoff = Date.now() - activeWindowDays * 24 * 60 * 60 * 1000;

  const ignoreStale = (targetPath: string, stats?: fs.Stats): boolean => {
    if (!stats) return false;
    if (stats.isDirectory()) return false;
    if (!targetPath.endsWith('.jsonl')) return true;
    return stats.mtimeMs < activeCutoff;
  };

  watcher = chokidar.watch(basePaths, {
    persistent: true,
    ignoreInitial: true,
    ignored: ignoreStale,
    awaitWriteFinish: {
      stabilityThreshold: 50,
      pollInterval: 20,
    },
    ignorePermissionErrors: true,
  });

  const isSessionFile = (p: string) => p.endsWith('.jsonl');

  watcher.on('add', (filePath) => {
    if (!isSessionFile(filePath)) return;
    void handleChange(filePath, 'add');
  });
  watcher.on('change', (filePath) => {
    if (!isSessionFile(filePath)) return;
    void handleChange(filePath, 'change');
  });
  watcher.on('unlink', (filePath) => {
    if (!isSessionFile(filePath)) return;
    // Drop any per-file debounce state so a removed (or rotated) file doesn't
    // leak a timer or a stale sync-cost entry.
    const queued = pending.get(filePath);
    if (queued) clearTimeout(queued);
    pending.delete(filePath);
    lastSyncCost.delete(filePath);
  });
  watcher.on('error', (err) => {
    log.error({ err }, 'chokidar error');
  });

  projectMap = await loadSessionProjectMap();
  projectMapRefreshAt = Date.now();

  log.info({ basePaths, activeWindowDays }, 'Session watcher started');
}

export async function stopSessionWatcher(): Promise<void> {
  if (!watcher) return;
  await watcher.close();
  watcher = null;
  inflight.clear();
  for (const t of pending.values()) clearTimeout(t);
  pending.clear();
  lastSyncCost.clear();
  log.info('Session watcher stopped');
}
