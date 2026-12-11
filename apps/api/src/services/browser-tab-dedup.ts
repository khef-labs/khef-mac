import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import type { PoolClient } from 'pg';
import { getClient } from '../db/client';
import { scanChrome } from './browser-tabs';
import {
  assertScan,
  persistScan,
  type Scan,
  type ScannedTab,
} from './browser-tab-store';
import { parseRestoreMarker } from './browser-tab-markers';
import { chromeParking } from './chrome-parking';

export interface DedupTab extends ScannedTab {
  keep: boolean;
  reason: string;
}
export interface DedupGroup {
  url: string;
  tabs: DedupTab[];
  survivor: ScannedTab;
}
export interface DedupPreview {
  id: string;
  observed_at: string;
  expires_at: string;
  groups: DedupGroup[];
  close_count: number;
  kept_count: number;
}
export interface DedupResult {
  closed: number;
  stopped: boolean;
  message: string;
  capture_updated: boolean;
}
export function planOpenTabDedup(
  scan: Scan,
  protectedTabs = new Set<string>(),
): DedupGroup[] {
  assertScan(scan);
  if (scan.outcome !== 'ok' || !scan.chrome_launch)
    throw Error(
      scan.message || 'Open Chrome and prepare a new duplicate preview.',
    );
  const grouped = new Map<string, ScannedTab[]>();
  for (const tab of [...scan.tabs].sort(
    (a, b) =>
      a.window_position - b.window_position || a.tab_position - b.tab_position,
  )) {
    const list = grouped.get(tab.url) || [];
    list.push(tab);
    grouped.set(tab.url, list);
  }
  return [...grouped]
    .filter(([, tabs]) => tabs.length > 1)
    .map(([url, tabs]) => {
      const survivor =
        tabs.find((tab) => tab.selected) ||
        tabs.find((tab) => protectedTabs.has(tab.tab_id)) ||
        tabs[0];
      const marker = !!parseRestoreMarker(url);
      return {
        url,
        survivor,
        tabs: tabs.map((tab) => ({
          ...tab,
          keep:
            marker ||
            tab.selected ||
            protectedTabs.has(tab.tab_id) ||
            tab.tab_id === survivor.tab_id,
          reason: marker
            ? 'Temporary restore tab; use Park cleanup'
            : tab.selected
              ? 'Selected tab'
              : protectedTabs.has(tab.tab_id)
                ? 'Needed by an unfinished restore'
                : tab.tab_id === survivor.tab_id
                  ? 'Keep one copy'
                  : 'Duplicate to close',
        })),
      };
    });
}
function fingerprint(scan: Scan, protectedTabs: Set<string>) {
  return JSON.stringify([
    scan.chrome_launch,
    [...protectedTabs].sort(),
    [...scan.tabs]
      .sort((a, b) => a.tab_id.localeCompare(b.tab_id))
      .map((tab) => [
        tab.tab_id,
        tab.window_id,
        tab.window_position,
        tab.tab_position,
        tab.url,
        tab.selected,
      ]),
  ]);
}
async function restoreDestinations(db: PoolClient, scan: Scan) {
  const rows = (
    await db.query(
      `SELECT w.restore_launch,i.restore_tab_id FROM browser.parking_batches b
    JOIN browser.parking_windows w ON w.batch_id=b.id JOIN browser.parking_items i ON i.parking_window_id=w.id
    WHERE b.machine=$1 AND b.finished_at IS NULL AND i.status IN ('closed','restoring') AND i.restore_tab_id IS NOT NULL`,
      [hostname()],
    )
  ).rows;
  return new Set<string>(
    rows
      .filter((row) => row.restore_launch === scan.chrome_launch)
      .map((row) => row.restore_tab_id),
  );
}
async function record(db: PoolClient, scan: Scan) {
  await db.query('BEGIN');
  try {
    await persistScan(db, scan);
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}
async function locked<T>(work: (db: PoolClient) => Promise<T>) {
  const db = await getClient(),
    keys: string[] = [];
  try {
    for (const key of [
      'browser.parking:' + hostname(),
      'browser.capture-machine:' + hostname(),
    ]) {
      if (
        !(
          await db.query(
            'SELECT pg_try_advisory_lock(hashtextextended($1,0)) locked',
            [key],
          )
        ).rows[0].locked
      )
        throw Error(
          'Another Chrome tab operation is in progress. Try again shortly.',
        );
      keys.push(key);
    }
    const blocked = (
      await db.query(
        `SELECT b.id FROM browser.parking_batches b WHERE b.machine=$1 AND b.finished_at IS NULL
      AND (b.phase<>'parked' OR EXISTS (SELECT 1 FROM browser.parking_windows w LEFT JOIN browser.parking_items i ON i.parking_window_id=w.id
      WHERE w.batch_id=b.id AND (w.allocation_started_at IS NOT NULL OR i.status IN ('closing','restoring') OR i.last_error_code IN ('allocation-uncertain','destination-occupied','destination-unverified'))))`,
        [hostname()],
      )
    ).rows;
    if (blocked.length)
      throw Error(
        'Finish or cancel the active preview or uncertain restore before removing duplicates. Stable parked batches can stay saved.',
      );
    return await work(db);
  } finally {
    try {
      for (const key of keys.reverse())
        await db.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [
          key,
        ]);
    } catch (error) {
      db.release(true);
      throw error;
    }
    db.release();
  }
}
export function createOpenTabDedupService(
  deps: {
    scan?: () => Promise<Scan>;
    chrome?: (action: string, input: any) => Promise<any>;
    now?: () => number;
    ttl?: number;
  } = {},
) {
  const scan = deps.scan || (() => scanChrome()),
    chrome = deps.chrome || chromeParking,
    now = deps.now || Date.now,
    ttl = deps.ttl || 5 * 60000;
  type Ticket = {
    preview: DedupPreview;
    fingerprint: string;
    launch: string;
    expires: number;
    state: 'preview' | 'processing' | 'used';
    result?: DedupResult;
    timer: ReturnType<typeof setTimeout>;
  };
  const tickets = new Map<string, Ticket>();
  function forget(id: string) {
    const ticket = tickets.get(id);
    if (ticket) clearTimeout(ticket.timer);
    tickets.delete(id);
  }
  function read(id: unknown) {
    if (typeof id !== 'string' || !tickets.has(id))
      throw Error(
        'This duplicate preview expired or the API restarted. Prepare a new preview.',
      );
    const ticket = tickets.get(id)!;
    if (now() >= ticket.expires) {
      forget(id);
      throw Error('This duplicate preview expired. Prepare a new preview.');
    }
    return ticket;
  }
  return {
    async preview(): Promise<DedupPreview> {
      return locked(async (db) => {
        const snapshot = await scan();
        await record(db, snapshot);
        const protectedTabs = await restoreDestinations(db, snapshot);
        const groups = planOpenTabDedup(snapshot, protectedTabs),
          id = randomUUID(),
          expires = now() + ttl;
        // One pending preview per service/machine; completed results may be replayed
        // briefly, but requests can never replay the close operations themselves.
        for (const [key, ticket] of tickets)
          if (ticket.state !== 'used') forget(key);
        while (tickets.size >= 16) forget(tickets.keys().next().value!);
        const preview = {
          id,
          observed_at: snapshot.observed_at.toISOString(),
          expires_at: new Date(expires).toISOString(),
          groups,
          close_count: groups
            .flatMap((group) => group.tabs)
            .filter((tab) => !tab.keep).length,
          kept_count: groups
            .flatMap((group) => group.tabs)
            .filter((tab) => tab.keep).length,
        };
        const timer = setTimeout(() => {
          if (tickets.get(id)?.state !== 'processing') forget(id);
        }, ttl);
        timer.unref();
        tickets.set(id, {
          preview,
          fingerprint: fingerprint(snapshot, protectedTabs),
          launch: snapshot.chrome_launch!,
          expires,
          state: 'preview',
          timer,
        });
        return structuredClone(preview);
      });
    },
    async confirm(id: unknown): Promise<DedupResult> {
      const initial = read(id);
      if (initial.result) return initial.result;
      if (initial.state !== 'preview')
        throw Error(
          'This duplicate preview was already used. Prepare a new preview.',
        );
      return locked(async (db) => {
        const ticket = read(id);
        if (ticket.result) return ticket.result;
        if (ticket.state !== 'preview')
          throw Error(
            'This duplicate preview was already used. Prepare a new preview.',
          );
        ticket.state = 'processing';
        let closed = 0,
          stopped = false,
          message = '',
          capture_updated = false,
          attempted = false;
        try {
          const current = await scan();
          await record(db, current);
          const protectedTabs = await restoreDestinations(db, current);
          if (
            current.outcome !== 'ok' ||
            fingerprint(current, protectedTabs) !== ticket.fingerprint
          )
            throw Error(
              'Chrome tabs changed since this preview. Prepare a new preview before closing anything.',
            );
          for (const group of ticket.preview.groups) {
            for (const tab of group.tabs.filter((tab) => !tab.keep)) {
              if (now() >= ticket.expires) {
                stopped = true;
                message =
                  'Preview expired during cleanup. Prepare a new preview for remaining duplicates.';
                break;
              }
              attempted = true;
              const result = await chrome('dedup-close', {
                instance: ticket.launch,
                item: { id: tab.tab_id, window: tab.window_id, url: tab.url },
                survivor: {
                  id: group.survivor.tab_id,
                  window: group.survivor.window_id,
                  url: group.url,
                },
              });
              if (result.closed !== true) {
                stopped = true;
                message =
                  'A tab changed, moved, closed or became selected. Stopped; prepare a new preview for remaining duplicates.';
                break;
              }
              closed++;
            }
            if (stopped) break;
          }
        } catch (error) {
          stopped = true;
          message = attempted
            ? 'Stopped after a Chrome error. A close result may be uncertain. Prepare a new preview; this request will not close tabs again.'
            : (error as Error).message;
        } finally {
          ticket.state = 'used';
        }
        // Record the actual final list. If this read fails, retain the known close
        // count and tell the UI rather than encouraging a write replay.
        try {
          const final = await scan();
          await record(db, final);
          capture_updated = final.outcome === 'ok';
        } catch {
          /* surfaced below */
        }
        const result = {
          closed,
          stopped,
          capture_updated,
          message:
            message ||
            `Closed ${closed} duplicate ${closed === 1 ? 'tab' : 'tabs'}. Selected tabs stayed open.`,
        };
        if (!capture_updated)
          result.message +=
            ' The latest capture could not be refreshed; capture again to update the list.';
        ticket.result = result;
        clearTimeout(ticket.timer);
        ticket.expires = now() + 60000;
        ticket.timer = setTimeout(() => forget(id as string), 60000);
        ticket.timer.unref();
        // Drop addresses once the one-use operation has finished.
        ticket.preview.groups = [];
        ticket.fingerprint = '';
        ticket.launch = '';
        return result;
      });
    },
    cancel(id: unknown) {
      if (typeof id !== 'string') throw Error('Invalid duplicate preview.');
      const ticket = tickets.get(id);
      if (ticket?.state === 'processing')
        throw Error('This duplicate cleanup is already running.');
      forget(id);
      return { canceled: true };
    },
  };
}
export const openTabDedup = createOpenTabDedupService();
