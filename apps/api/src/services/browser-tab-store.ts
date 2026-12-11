import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { getClient, query } from '../db/client';

export interface ScannedTab {
  tab_id: string;
  window_id: string;
  window_position: number;
  tab_position: number;
  title: string;
  url: string;
  selected: boolean;
}
export interface Scan {
  machine: string;
  observed_at: Date;
  chrome_launch: string | null;
  front_window_id: string | null;
  source: 'manual' | 'scheduled' | 'parking';
  outcome: 'ok' | 'closed' | 'denied' | 'error';
  message: string | null;
  job_id?: string;
  tabs: ScannedTab[];
}

/** Normalize authority only. URL.toString() would also rewrite paths/dot segments. */
export function pageIdentity(exact: string): string {
  const match = /^(https?):\/\/([^/?#]*)(.*)$/i.exec(exact);
  if (!match) return exact;
  try {
    const scheme = match[1].toLowerCase();
    const authority = match[2];
    const userEnd = authority.lastIndexOf('@') + 1;
    const credentials = authority.slice(0, userEnd);
    const parsed = new URL(scheme + '://' + authority);
    return (
      scheme +
      '://' +
      credentials +
      parsed.hostname.toLowerCase() +
      (parsed.port ? ':' + parsed.port : '') +
      match[3]
    );
  } catch {
    return exact;
  }
}
function hostOf(url: string) {
  try {
    const parsed = new URL(url);
    return parsed.hostname || parsed.protocol;
  } catch {
    return 'Other';
  }
}
export async function transaction<T>(
  work: (db: PoolClient) => Promise<T>,
): Promise<T> {
  const db = await getClient();
  try {
    await db.query('BEGIN');
    const result = await work(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}
export function assertScan(scan: Scan) {
  if (
    !Number.isFinite(scan.observed_at.getTime()) ||
    !scan.machine ||
    (scan.outcome === 'ok' && !scan.chrome_launch) ||
    (scan.outcome !== 'ok' && scan.tabs.length)
  )
    throw Error('Invalid Chrome scan');
  if (scan.tabs.length > 20000) throw Error('Chrome scan exceeds tab limit');
  const seen = new Set<string>();
  for (const tab of scan.tabs) {
    if (
      typeof tab.tab_id !== 'string' ||
      !tab.tab_id ||
      typeof tab.window_id !== 'string' ||
      !tab.window_id ||
      typeof tab.title !== 'string' ||
      typeof tab.url !== 'string' ||
      typeof tab.selected !== 'boolean' ||
      !Number.isInteger(tab.tab_position) ||
      tab.tab_position < 1 ||
      !Number.isInteger(tab.window_position) ||
      tab.window_position < 1 ||
      seen.has(tab.tab_id)
    )
      throw Error('Invalid Chrome tab');
    seen.add(tab.tab_id);
  }
}
export async function persistScan(
  db: PoolClient,
  scan: Scan,
): Promise<{ id: string; count: number; state_ids: string[] }> {
  assertScan(scan);
  // Also serializes shared page-title updates across captures of different machines.
  // Small local batches favor predictable history over concurrent catalog writes.
  await db.query(
    "SELECT pg_advisory_xact_lock(hashtextextended('browser.capture-store',0))",
  );
  const {
    rows: [capture],
  } = await db.query(
    `INSERT INTO browser.captures(machine,observed_at,chrome_launch,front_window_id,source,outcome,message,job_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [
      scan.machine,
      scan.observed_at,
      scan.chrome_launch,
      scan.front_window_id,
      scan.source,
      scan.outcome,
      scan.message,
      scan.job_id || null,
    ],
  );
  const ids: string[] = [];
  for (const tab of scan.tabs) {
    const identity = pageIdentity(tab.url);
    const {
      rows: [page],
    } = await db.query(
      `INSERT INTO browser.pages(identity_url,host,latest_title,title_observed_at,identity_hash) VALUES($1,$2,$3,$4,$5)
      ON CONFLICT(identity_hash) DO UPDATE SET latest_title=CASE WHEN excluded.title_observed_at >= browser.pages.title_observed_at THEN excluded.latest_title ELSE browser.pages.latest_title END,
      title_observed_at=greatest(browser.pages.title_observed_at,excluded.title_observed_at)
      RETURNING id,identity_url`,
      [
        identity,
        hostOf(identity),
        tab.title,
        scan.observed_at,
        createHash('sha256').update(identity).digest(),
      ],
    );
    if (page.identity_url !== identity)
      throw Error('Page identity hash collision');
    const {
      rows: [live],
    } = await db.query(
      `INSERT INTO browser.tabs(machine,chrome_launch,chrome_tab_id,first_seen,last_seen) VALUES($1,$2,$3,$4,$4)
      ON CONFLICT(machine,chrome_launch,chrome_tab_id) DO UPDATE SET first_seen=least(browser.tabs.first_seen,excluded.first_seen),last_seen=greatest(browser.tabs.last_seen,excluded.last_seen) RETURNING id`,
      [scan.machine, scan.chrome_launch, tab.tab_id, scan.observed_at],
    );
    const details = [
      String(page.id),
      tab.url,
      tab.title,
      tab.window_id,
      tab.window_position,
      tab.tab_position,
    ];
    const hash = createHash('sha256').update(JSON.stringify(details)).digest();
    const {
      rows: [state],
    } = await db.query(
      `INSERT INTO browser.tab_states(tab_id,page_id,exact_url,title_at_capture,chrome_window_id,window_position,tab_position,state_hash)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(tab_id,state_hash) DO UPDATE SET state_hash=excluded.state_hash RETURNING id`,
      [
        live.id,
        page.id,
        tab.url,
        tab.title,
        tab.window_id,
        tab.window_position,
        tab.tab_position,
        hash,
      ],
    );
    await db.query(
      'INSERT INTO browser.capture_items(capture_id,state_id,selected_in_window) VALUES($1,$2,$3)',
      [capture.id, state.id, tab.selected],
    );
    ids.push(state.id);
  }
  return { id: capture.id, count: ids.length, state_ids: ids };
}

export async function machines() {
  return query<{ machine: string; observed_at: Date }>(
    `SELECT machine,max(observed_at) observed_at FROM browser.captures GROUP BY machine ORDER BY machine`,
  );
}
