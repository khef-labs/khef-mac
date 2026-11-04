import { logger } from '../lib/logger';
import { gatherProcessRows, extractAppName, type ProcessRow } from '../routes/stats';

const log = logger.child({ component: 'process-kill' });

export type KillSignal = 'SIGTERM' | 'SIGKILL';

export interface KillResult {
  killed: boolean;
  pid: number;
  signal: KillSignal;
  /** Machine-readable refusal cause when `killed` is false. */
  reason?:
    | 'not-alive'
    | 'protected-pid'
    | 'self'
    | 'name-mismatch'
    | 'signal-failed';
  message?: string;
  /** The command line the server observed, for the caller to log or display. */
  matched_name?: string;
}

/** Check whether a PID exists, without signalling it. */
export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to another user — alive, just
    // not ours to signal. Only ESRCH ("no such process") means dead.
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

/**
 * Command-line patterns for khef's own stack. Killing any of these from the
 * Stats page takes down part of the tool the user is clicking in — the UI proxy
 * and Vite dev server are siblings of this process, so the ancestor walk alone
 * does not cover them. Learned the hard way: targeting the PID listening on the
 * API port killed `server/proxy.js` and took the web UI offline.
 */
const KHEF_STACK_PATTERNS: RegExp[] = [
  /khef\/apps\/ui\/server\/proxy\.js/,
  /khef\/apps\/api\/node_modules\/tsx.*src\/index\.ts/,
  /khef\/apps\/ui\/node_modules\/\.bin\/vite/,
  /khef\/apps\/api\/mcp-server\/build\/index\.js/,
];

/**
 * PIDs that must never be signalled: init, this process, its ancestors (killing
 * the parent shell takes the API down with it), and khef's own stack.
 *
 * The ancestor walk uses the same `ps` snapshot as the caller so it costs
 * nothing extra, and it stops at init or a cycle.
 */
function protectedPids(rows: ProcessRow[]): Set<number> {
  const protectedSet = new Set<number>([0, 1]);
  const byPid = new Map<number, ProcessRow>();
  for (const row of rows) byPid.set(row.pid, row);

  // This process and everything that spawned it.
  let cur: number | undefined = process.pid;
  for (let i = 0; i < 30 && cur !== undefined; i++) {
    protectedSet.add(cur);
    const row: ProcessRow | undefined = byPid.get(cur);
    if (!row || row.ppid <= 1 || row.ppid === cur) break;
    cur = row.ppid;
  }

  // khef's own stack, wherever it sits in the tree.
  for (const row of rows) {
    if (KHEF_STACK_PATTERNS.some((re) => re.test(row.args))) {
      protectedSet.add(row.pid);
    }
  }

  return protectedSet;
}

/**
 * Signal an arbitrary system PID on behalf of the Stats page.
 *
 * Unlike `terminateSession`, the PID here comes straight from the client, so
 * none of that function's "the PID came out of our own database" safety holds.
 * The guards below stand in for it:
 *
 *  1. Liveness — refuse a PID that is already gone.
 *  2. Protected set — refuse init, this process, its ancestors, and any
 *     part of khef's own stack (the UI proxy and Vite are siblings, not
 *     ancestors, so the walk alone misses them).
 *  3. Identity re-check — the Stats page caches rows for up to 30s and PIDs are
 *     recycled, so the client sends the process name it displayed and we refuse
 *     when the live command line no longer matches. Without this, a kill issued
 *     against a stale row can land on an unrelated process.
 *
 * The signal is whatever the caller asked for; the UI offers SIGTERM and
 * SIGKILL as separate actions.
 */
export async function killProcess(
  pid: number,
  signal: KillSignal,
  expectedName?: string
): Promise<KillResult> {
  const base = { pid, signal };

  if (!Number.isInteger(pid) || pid <= 0) {
    return { ...base, killed: false, reason: 'protected-pid', message: `Invalid pid ${pid}` };
  }

  // Cheap constant guards first, before any liveness probe or ps scrape, so a
  // protected pid reports the accurate reason rather than a permissions
  // artifact.
  if (pid === process.pid) {
    return { ...base, killed: false, reason: 'self', message: 'Refusing to kill the khef API process' };
  }
  if (pid === 0 || pid === 1) {
    return { ...base, killed: false, reason: 'protected-pid', message: `Refusing to kill protected process ${pid}` };
  }

  if (!isPidAlive(pid)) {
    return {
      ...base,
      killed: false,
      reason: 'not-alive',
      // Common and benign: the Stats page caches rows for up to 30s with
      // auto-refresh off by default, so short-lived processes are routinely
      // already gone by the time the user clicks. Say so, rather than leaving
      // them wondering whether the kill silently failed.
      message: `Process ${pid} has already exited (the list may be out of date — refresh to see current processes)`,
    };
  }

  let rows: ProcessRow[];
  try {
    rows = await gatherProcessRows(true);
  } catch (err) {
    log.warn({ err, pid }, 'failed to gather process rows for kill guard');
    return {
      ...base,
      killed: false,
      reason: 'signal-failed',
      message: 'Could not read the process table to verify this PID',
    };
  }

  if (protectedPids(rows).has(pid)) {
    const row = rows.find((r) => r.pid === pid);
    return {
      ...base,
      killed: false,
      reason: 'protected-pid',
      matched_name: row ? extractAppName(row.args) : undefined,
      message: `Refusing to kill protected process ${pid} — it is part of the khef stack`,
    };
  }

  const row = rows.find((r) => r.pid === pid);
  // A missing row is not evidence that the PID is safe to signal. The process
  // could have exited during the snapshot, or the snapshot could be incomplete.
  if (!row) {
    return {
      ...base,
      killed: false,
      reason: 'signal-failed',
      message: `Could not verify process ${pid} in the current process table`,
    };
  }
  const liveName = extractAppName(row.args);

  // Identity re-check. Only enforced when the caller tells us what it saw —
  // a caller that omits expectedName is opting out knowingly.
  if (expectedName && liveName && liveName !== expectedName) {
    return {
      ...base,
      killed: false,
      reason: 'name-mismatch',
      matched_name: liveName,
      message: `PID ${pid} is now "${liveName}", not "${expectedName}" — refusing to kill a recycled PID`,
    };
  }

  try {
    process.kill(pid, signal);
  } catch (err) {
    log.warn({ err, pid, signal }, 'kill failed');
    return {
      ...base,
      killed: false,
      reason: 'signal-failed',
      matched_name: liveName,
      message: err instanceof Error ? err.message : String(err),
    };
  }

  log.info({ pid, signal, name: liveName }, 'process signalled from stats page');
  return { ...base, killed: true, matched_name: liveName };
}
