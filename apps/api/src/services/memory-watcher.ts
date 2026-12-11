import { query } from '../db/client';
import { logger } from '../lib/logger';
import { gatherProcessRows, findRootAppName, getPhysFootprint, type ProcessRow } from '../routes/stats';
import { clearNotification, getNotification, raiseNotification } from './notifications';

const log = logger.child({ component: 'memory-watcher' });

const CHECK_INTERVAL_MS = 30_000;
const DEFAULT_ITERM_WARN_BYTES = 20 * 1024 * 1024 * 1024; // 20 GB
const DEFAULT_CHROME_RENDERER_WARN_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB per renderer
// Re-alert only once RSS has grown this much past the value that triggered the
// last alert. Applies whether or not the user dismissed it — a warning already
// on screen is not news until the leak has meaningfully worsened.
const GROWTH_REALERT_FACTOR = 0.10;
// Hysteresis: once warned, keep the alert alive until RSS falls this far below
// the warn threshold. Without a band, RSS parked on the boundary (18.1 GB vs an
// 18.0 GB threshold) drops below for one tick, clearNotification deletes the
// record, and the next up-crossing is a first raise against an empty store —
// so every wobble produced a fresh desktop notification.
const CLEAR_HYSTERESIS_FACTOR = 0.10;
// Only pay for vmmap once the rough estimate is within this fraction of the
// threshold. Below it the alert is not close to firing and precision is wasted.
const REFINE_NEAR_THRESHOLD_FACTOR = 0.80;
// How many of the heaviest processes get a real phys_footprint reading.
const REFINE_TOP_N = 10;

let interval: NodeJS.Timeout | null = null;
let tickInFlight = false;
let trackedChromeRendererIds = new Set<string>();
// Indirection so tests can drive tick() with synthetic process rows instead of
// whatever happens to be running on the host.
let processRowSource: () => Promise<ProcessRow[]> = gatherProcessRows;

function formatGB(bytes: number): string {
  const gb = bytes / (1024 * 1024 * 1024);
  return gb >= 10 ? `${gb.toFixed(1)} GB` : `${gb.toFixed(2)} GB`;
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

async function getNumberSetting(key: string, fallback: number): Promise<number> {
  const raw = await getSetting(key);
  if (raw == null) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function sumAppRss(
  rows: ProcessRow[],
  targetApp: string
): { rss: number; pids: number; matched: ProcessRow[] } {
  const byPid = new Map<number, ProcessRow>();
  for (const row of rows) byPid.set(row.pid, row);

  let total = 0;
  const matched: ProcessRow[] = [];
  for (const row of rows) {
    const rss = row.mem + row.cmprs;
    if (rss === 0) continue;
    const root = findRootAppName(row.pid, byPid);
    if (root === targetApp) {
      total += rss;
      matched.push(row);
    }
  }
  return { rss: total, pids: matched.length, matched };
}

async function checkChromeRenderers(rows: ProcessRow[], threshold: number): Promise<void> {
  const byPid = new Map(rows.map(row => [row.pid, row]));
  const renderers = rows.filter(row =>
    findRootAppName(row.pid, byPid) === 'Google Chrome' &&
    /(?:^|\s)--type=renderer(?:\s|$)/.test(row.args)
  );
  const currentIds = new Set(renderers.map(row => `memory.chrome.renderer.${row.pid}`));
  for (const id of trackedChromeRendererIds) {
    if (!currentIds.has(id)) clearNotification(id);
  }
  trackedChromeRendererIds = currentIds;

  // vmmap is expensive; only renderers near the threshold need a precise
  // physical-footprint reading. On a memory-constrained host there cannot be
  // many renderers over 2 GB, but cap the work if the threshold is lowered.
  const candidates = renderers
    .filter(row => row.mem + row.cmprs >= threshold * REFINE_NEAR_THRESHOLD_FACTOR)
    .sort((a, b) => (b.mem + b.cmprs) - (a.mem + a.cmprs))
    .slice(0, REFINE_TOP_N);
  const footprints = new Map(await Promise.all(candidates.map(async row => {
    try {
      return [row.pid, await getPhysFootprint(row.pid)] as const;
    } catch {
      return [row.pid, null] as const;
    }
  })));

  for (const row of renderers) {
    const id = `memory.chrome.renderer.${row.pid}`;
    const rough = row.mem + row.cmprs;
    if (rough < threshold * (1 - CLEAR_HYSTERESIS_FACTOR)) {
      clearNotification(id);
      continue;
    }
    // A renderer can exit during the scan; keep the rough reading if vmmap
    // could not obtain a footprint.
    const bytes = footprints.get(row.pid) ?? rough;
    if (bytes < threshold * (1 - CLEAR_HYSTERESIS_FACTOR)) {
      clearNotification(id);
      continue;
    }
    if (bytes < threshold) continue;

    const existing = getNotification(id);
    if (existing) {
      const anchorSource = existing.dismissed ? existing.dismissed_meta : existing.meta;
      const anchor = Number(anchorSource?.rss_bytes);
      if (Number.isFinite(anchor) && anchor > 0) {
        if (bytes < anchor * (1 + GROWTH_REALERT_FACTOR)) continue;
        clearNotification(id);
      } else if (existing.dismissed) {
        continue;
      }
    }

    raiseNotification({
      id,
      kind: 'memory.warn',
      severity: 'warning',
      alert_key: `threshold:${threshold}`,
      title: `Chrome renderer above ${formatGB(threshold)}`,
      body: `Process PID ${row.pid} uses ${formatGB(bytes)}. Find it in Chrome Task Manager to identify the tab or frame; a renderer may serve more than one tab.`,
      dismissible: true,
      meta: { app: 'Google Chrome', process_type: 'renderer', pid: row.pid, rss_bytes: bytes, threshold_bytes: threshold },
    });
  }
}

/**
 * Replace the mem+cmprs estimate with the real phys_footprint for the heaviest
 * processes.
 *
 * `cmprs` is the *uncompressed* size of pages macOS has compressed, not the RAM
 * they now occupy — macOS compresses roughly 3-4:1 — so mem+cmprs overstates
 * physical pressure. Measured at ~1.07x on a typical iTerm tree and ~2x on a
 * process with a lot of cold memory (a Docker VM), which is why the alert could
 * trip while real usage was materially lower.
 *
 * vmmap costs 0.5-2s per PID and the iTerm tree can run to dozens of processes,
 * so only the top REFINE_TOP_N by estimate are refined; the tail keeps its
 * estimate. Callers gate this on being near the threshold so the common case
 * pays nothing.
 */
async function refineTotal(matched: ProcessRow[], rough: number): Promise<number> {
  const top = [...matched]
    .sort((a, b) => (b.mem + b.cmprs) - (a.mem + a.cmprs))
    .slice(0, REFINE_TOP_N);

  let refined = rough;
  for (const row of top) {
    try {
      const actual = await getPhysFootprint(row.pid);
      if (actual == null) continue;
      refined += actual - (row.mem + row.cmprs);
    } catch {
      // vmmap can fail on a process that exited or that we cannot inspect;
      // that PID simply keeps its estimate.
    }
  }
  return Math.max(0, refined);
}

async function tick(): Promise<void> {
  if (tickInFlight) return;
  tickInFlight = true;
  try {
    await runTick();
  } finally {
    tickInFlight = false;
  }
}

async function runTick(): Promise<void> {
  const enabled = await getBooleanSetting('memory.watch.enabled', true);
  if (!enabled) return;

  const threshold = await getNumberSetting('memory.iterm.warn_bytes', DEFAULT_ITERM_WARN_BYTES);
  const chromeThreshold = await getNumberSetting('memory.chrome.renderer.warn_bytes', DEFAULT_CHROME_RENDERER_WARN_BYTES);

  let rows: ProcessRow[];
  try {
    rows = await processRowSource();
  } catch (err) {
    log.warn({ err }, 'failed to gather process rows');
    return;
  }

  await checkChromeRenderers(rows, chromeThreshold);

  const { rss: roughRss, pids, matched } = sumAppRss(rows, 'iTerm');
  const id = 'memory.iterm';

  // mem+cmprs overstates physical memory, so refine before comparing against
  // the threshold — but only when the estimate is close enough to matter.
  const rss =
    roughRss >= threshold * REFINE_NEAR_THRESHOLD_FACTOR
      ? await refineTotal(matched, roughRss)
      : roughRss;

  const existing = getNotification(id);

  // Hysteresis on the clear side. Only drop the record once RSS has fallen
  // clearly below the threshold; inside the band the existing alert simply
  // persists, so boundary wobble never manufactures a fresh first raise.
  const clearBelow = threshold * (1 - CLEAR_HYSTERESIS_FACTOR);
  if (rss < clearBelow) {
    clearNotification(id);
    return;
  }
  if (rss < threshold) {
    // In the band: below the warn line but not yet clear. Never raise here —
    // either an alert is already standing, or the user was never warned at
    // this level in the first place.
    return;
  }

  // Growth gate. The anchor is the RSS that produced the last alert the user
  // actually saw, whether or not they dismissed it. Re-alert only once the
  // leak has grown GROWTH_REALERT_FACTOR beyond it.
  if (existing) {
    const anchorSource = existing.dismissed ? existing.dismissed_meta : existing.meta;
    const anchor = Number(anchorSource?.rss_bytes);
    if (Number.isFinite(anchor) && anchor > 0) {
      if (rss < anchor * (1 + GROWTH_REALERT_FACTOR)) return;
      // Grown past the gate — clear so the raise below is a fresh, visible
      // notification (this also resets any dismissal).
      clearNotification(id);
    } else if (existing.dismissed) {
      // Dismissed with an unusable anchor — stay silent rather than falling
      // through to a re-raise.
      return;
    }
  }

  // The title must stay stable between resurfaces. raiseNotification emits a
  // 'raised' delta whenever the title changes, and the UI fires a desktop
  // notification for anything missing from its toast-seen cache — which a
  // dismissal purges. formatGB renders two decimals below 10 GB, so RSS
  // drifting by ~10MB was enough to re-notify on every 30s tick. The exact
  // figure lives in the body (and meta) instead; the title carries the
  // threshold that was crossed.
  raiseNotification({
    id,
    kind: 'memory.warn',
    severity: 'warning',
    // The crossed threshold is the alert condition — RSS drift above it is not
    // news. A re-alert past the growth gate goes through clearNotification,
    // which drops the record entirely and so counts as a fresh raise.
    alert_key: `threshold:${threshold}`,
    title: `iTerm memory above ${formatGB(threshold)}`,
    body: `Currently ${formatGB(rss)} across ${pids} process${pids === 1 ? '' : 'es'}. Consider closing idle tabs — long Claude Code sessions can accumulate scrollback and leak memory.`,
    dismissible: true,
    meta: { app: 'iTerm', rss_bytes: rss, threshold_bytes: threshold, pid_count: pids },
  });
}

export function startMemoryWatcher(): void {
  if (interval) return;
  // Kick off one check immediately, then every CHECK_INTERVAL_MS
  void tick();
  interval = setInterval(() => void tick(), CHECK_INTERVAL_MS);
  log.info({ interval_ms: CHECK_INTERVAL_MS }, 'memory watcher started');
}

export function stopMemoryWatcher(): void {
  if (interval) {
    clearInterval(interval);
    interval = null;
    log.info('memory watcher stopped');
  }
}

export async function __runMemoryWatcherTickForTest(): Promise<void> {
  await tick();
}

export function __setMemoryWatcherProcessSourceForTest(
  source: (() => Promise<ProcessRow[]>) | null
): void {
  processRowSource = source ?? gatherProcessRows;
}
