import { FastifyPluginAsync } from 'fastify';
import { getContextWindowSize } from '../services/session-context-watcher';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { query, querySingle } from '../db/client';
import {
  estimateCostWithStatus,
  getTodayUsage,
  type UnpricedUsageModel,
  type UsageAssistant,
} from '../services/usage';

const execFileAsync = promisify(execFile);

function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  const value = bytes / Math.pow(1024, i);
  return `${parseFloat(value.toFixed(1))} ${units[i]}`;
}

interface ProcessInstance {
  pid: number;
  name?: string;
  rss: number;
  rss_human: string;
  cpu: number;
  session_nickname?: string;
  session_id?: string;
}

interface SessionPidInfo {
  nickname: string;
  id: string;
}

// Map active-session PIDs → nickname/session_id so drill-down rows can show
// which running Claude Code session a process belongs to.
async function getActiveSessionPidMap(): Promise<Map<number, SessionPidInfo>> {
  try {
    const rows = await query<{ pid: number; nickname: string | null; id: string }>(
      "SELECT pid, nickname, id FROM sessions WHERE pid IS NOT NULL AND status = 'active'"
    );
    const map = new Map<number, SessionPidInfo>();
    for (const r of rows) {
      if (r.nickname) map.set(r.pid, { nickname: r.nickname, id: r.id });
    }
    return map;
  } catch {
    return new Map();
  }
}

interface ProcessGroup {
  name: string;
  count: number;
  rss: number;
  rss_human: string;
  cpu: number;
  instances: ProcessInstance[];
}

// Back-compat aliases — the response shape kept these names.
type KhefProcessInstance = ProcessInstance;
type KhefProcessGroup = ProcessGroup;
type AppInstance = ProcessInstance;
type AppGroup = ProcessGroup;

export interface ProcessRow {
  pid: number;
  ppid: number;
  mem: number;    // resident bytes
  cmprs: number;  // compressed bytes
  cpu: number;
  args: string;
}

// A short-lived snapshot also lets the memory watcher share top+ps work with
// a concurrent System page request without making the process list feel stale.
const PROCESS_ROWS_TTL_MS = 2_000;
let processRowsCache: { rows: ProcessRow[]; ts: number } | null = null;
let processRowsInFlight: Promise<ProcessRow[]> | null = null;

export function gatherProcessRows(fresh = false): Promise<ProcessRow[]> {
  // Actions that signal a PID must inspect the current process table. A cached
  // row can refer to a different process after PID reuse, or omit a new one.
  if (fresh) return collectProcessRows();
  if (processRowsCache && Date.now() - processRowsCache.ts < PROCESS_ROWS_TTL_MS) {
    return Promise.resolve(processRowsCache.rows);
  }
  if (!processRowsInFlight) {
    processRowsInFlight = collectProcessRows().then((rows) => {
      processRowsCache = { rows, ts: Date.now() };
      return rows;
    }).finally(() => { processRowsInFlight = null; });
  }
  return processRowsInFlight;
}

async function collectProcessRows(): Promise<ProcessRow[]> {
  const [topOut, psOut] = await Promise.all([
    execFileAsync('top', ['-l', '1', '-stats', 'pid,mem,cmprs,cpu', '-o', 'mem']),
    execFileAsync('ps', ['-Ao', 'pid,ppid,args']),
  ]);

  const psInfo = new Map<number, { ppid: number; args: string }>();
  for (const line of psOut.stdout.trim().split('\n').slice(1)) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (m) psInfo.set(parseInt(m[1], 10), { ppid: parseInt(m[2], 10), args: m[3] });
  }

  const topLines = topOut.stdout.split('\n');
  let dataStart = -1;
  for (let i = 0; i < topLines.length; i++) {
    if (/^\s*PID\b/.test(topLines[i])) {
      dataStart = i + 1;
      break;
    }
  }
  if (dataStart === -1) return [];

  const rows: ProcessRow[] = [];
  for (let i = dataStart; i < topLines.length; i++) {
    const parts = topLines[i].trim().split(/\s+/);
    if (parts.length < 4) continue;
    const pid = parseInt(parts[0], 10);
    if (isNaN(pid)) continue;
    const info = psInfo.get(pid);
    // `top -l 1` and `ps` run concurrently and `top` takes a second or two to
    // sample, so a short-lived process can appear in top's output yet be gone
    // by the time ps runs. Those rows used to be kept with ppid 0 and an empty
    // command line, which surfaced dead PIDs (and unnamed rows) on the Stats
    // page — and made the kill action refuse with "already exited". No ps
    // entry means the process was not there when we looked; drop it.
    if (!info) continue;
    rows.push({
      pid,
      ppid: info.ppid,
      mem: parseTopMem(parts[1]),
      cmprs: parseTopMem(parts[2]),
      cpu: parseFloat(parts[3]),
      args: info.args,
    });
  }
  return rows;
}

// Walk the PPID chain to find the outermost `.app/` bundle ancestor — used so
// all descendants of iTerm2 (iTermServer → login → bash → claude → …) roll up
// under "iTerm" the same way Chrome helpers roll up under "Google Chrome".
export function findRootAppName(pid: number, byPid: Map<number, ProcessRow>): string | null {
  let cur = pid;
  let outermost: string | null = null;
  for (let i = 0; i < 30; i++) {
    const row = byPid.get(cur);
    if (!row) break;
    const m = row.args.match(/\/([^/]+)\.app\//);
    if (m) outermost = m[1];
    if (row.ppid <= 1 || row.ppid === cur) break;
    cur = row.ppid;
  }
  return outermost;
}

// Walk the PPID chain to find the nearest ancestor PID registered as an active
// Claude Code session. Lets node workers (children of the claude CLI) inherit
// the session nickname of their parent.
function findSessionAncestor(
  pid: number,
  byPid: Map<number, ProcessRow>,
  sessionPids: Map<number, SessionPidInfo>
): SessionPidInfo | undefined {
  let cur = pid;
  for (let i = 0; i < 10; i++) {
    const hit = sessionPids.get(cur);
    if (hit) return hit;
    const row = byPid.get(cur);
    if (!row || row.ppid <= 1 || row.ppid === cur) break;
    cur = row.ppid;
  }
  return undefined;
}

async function getKhefProcesses(
  rows: ProcessRow[],
  sessionPids: Map<number, SessionPidInfo>
): Promise<{ processes: ProcessGroup[]; total_rss: number; total_rss_human: string }> {
  const byPid = new Map<number, ProcessRow>();
  for (const row of rows) byPid.set(row.pid, row);
  const patterns: { name: string; match: RegExp }[] = [
    { name: 'API server', match: /khef\/apps\/api\/node_modules\/tsx.*src\/index\.ts/ },
    { name: 'API tsx watch', match: /tsx watch.*src\/index\.ts/ },
    { name: 'API esbuild', match: /khef\/apps\/api\/node_modules\/@esbuild/ },
    { name: 'UI dev server (Vite)', match: /khef\/apps\/ui\/node_modules\/.bin\/vite/ },
    { name: 'UI esbuild', match: /khef\/apps\/ui\/node_modules\/@esbuild/ },
    { name: 'Embed server', match: /embed_server\.py/ },
    { name: 'MCP server', match: /khef\/apps\/api\/mcp-server\/build\/index\.js/ },
  ];

  const groups = new Map<string, { count: number; rss: number; cpu: number; instances: ProcessInstance[] }>();
  const seen = new Set<number>();

  for (const row of rows) {
    if (seen.has(row.pid) || !row.args) continue;
    for (const pattern of patterns) {
      if (pattern.match.test(row.args)) {
        seen.add(row.pid);
        const rss = row.mem + row.cmprs;
        const sess = findSessionAncestor(row.pid, byPid, sessionPids);
        const procName = extractAppName(row.args);
        const inst: ProcessInstance = {
          pid: row.pid, rss, rss_human: formatBytes(rss), cpu: row.cpu,
          ...(procName && procName !== pattern.name ? { name: procName } : {}),
          ...(sess ? { session_nickname: sess.nickname, session_id: sess.id } : {}),
        };
        const existing = groups.get(pattern.name);
        if (existing) {
          existing.count++;
          existing.rss += rss;
          existing.cpu += row.cpu;
          existing.instances.push(inst);
        } else {
          groups.set(pattern.name, { count: 1, rss, cpu: row.cpu, instances: [inst] });
        }
        break;
      }
    }
  }

  const rough: ProcessGroup[] = Array.from(groups.entries())
    .map(([name, g]) => ({
      name, count: g.count, rss: g.rss, rss_human: formatBytes(g.rss),
      cpu: Math.round(g.cpu * 10) / 10,
      instances: g.instances.sort((a, b) => b.rss - a.rss),
    }))
    .sort((a, b) => b.rss - a.rss);
  const processes = await refineWithPhysFootprint(rough, 20);
  const total_rss = processes.reduce((sum, p) => sum + p.rss, 0);
  return { processes, total_rss, total_rss_human: formatBytes(total_rss) };
}

export function extractAppName(comm: string): string {
  // macOS .app bundle: /Applications/Google Chrome.app/... → "Google Chrome"
  const appMatch = comm.match(/\/([^/]+)\.app\//);
  if (appMatch) return appMatch[1];

  // Binary name from path: /opt/homebrew/.../node → "node"
  const parts = comm.split('/');
  return parts[parts.length - 1] || comm;
}

// Parse a top memory value like "234M", "1.2G", "832K", "45B", "500M+" into bytes.
function parseTopMem(value: string): number {
  const m = value.match(/^([\d.]+)([BKMGT]?)[+-]?$/i);
  if (!m) return 0;
  const mult: Record<string, number> = {
    '': 1, B: 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4,
  };
  return Math.round(parseFloat(m[1]) * (mult[m[2].toUpperCase()] || 1));
}

// Module-level cache of phys_footprint bytes per PID. `vmmap` runs 0.5-2s per PID,
// so caching avoids re-paying that cost on back-to-back stats requests.
const footprintCache = new Map<number, { bytes: number | null; ts: number }>();
const footprintInFlight = new Map<number, Promise<number | null>>();
// Session detail reads once on open; the process dashboard can poll every 5s.
// Keep its expensive vmmap value for two minutes while top/ps refresh CPU and
// process membership at the selected dashboard interval.
const FOOTPRINT_CACHE_TTL_MS = 30_000;
const STATS_FOOTPRINT_CACHE_TTL_MS = 120_000;
// A busy or exited process should not trigger vmmap on every dashboard poll.
const FOOTPRINT_FAILURE_TTL_MS = 30_000;

// `vmmap --summary` takes 0.5-2s on a small process but much longer on large
// ones (a 20+GB VM can take several seconds). With many PIDs refined at once,
// contention pushes each call well past a tight budget, so use a generous
// per-call timeout and cap how many run concurrently. Without the cap, a
// Promise.all over 20 PIDs spawned 20 vmmap subprocesses that starved each
// other, every call timed out, refinement came back empty, and the page fell
// back to the inflated raw RSS (e.g. a VM showing 23GB instead of ~8GB).
const FOOTPRINT_TIMEOUT_MS = 15_000;
const FOOTPRINT_CONCURRENCY = 4;
let activeFootprintCalls = 0;
const footprintWaiters: Array<() => void> = [];

async function withFootprintSlot<T>(work: () => Promise<T>): Promise<T> {
  if (activeFootprintCalls >= FOOTPRINT_CONCURRENCY) {
    await new Promise<void>((resolve) => footprintWaiters.push(resolve));
  } else {
    activeFootprintCalls++;
  }
  try {
    return await work();
  } finally {
    const next = footprintWaiters.shift();
    if (next) next(); // Hand the occupied slot to the next caller.
    else activeFootprintCalls--;
  }
}

function pruneFootprintCache(aliveRows: ProcessRow[]): void {
  const alive = new Set(aliveRows.map((r) => r.pid));
  for (const pid of footprintCache.keys()) {
    if (!alive.has(pid)) footprintCache.delete(pid);
  }
}

// Return phys_footprint bytes for a single PID, hitting the shared TTL cache
// first. Exported so other routes (e.g., session detail) can show live memory
// for a specific process without duplicating the vmmap + cache logic.
function isFreshFootprint(cached: { bytes: number | null; ts: number } | undefined, maxAgeMs: number): boolean {
  return !!cached && Date.now() - cached.ts < (cached.bytes == null ? FOOTPRINT_FAILURE_TTL_MS : maxAgeMs);
}

export async function getPhysFootprint(pid: number, maxAgeMs = FOOTPRINT_CACHE_TTL_MS): Promise<number | null> {
  const cached = footprintCache.get(pid);
  if (cached && isFreshFootprint(cached, maxAgeMs)) {
    return cached.bytes;
  }
  const existing = footprintInFlight.get(pid);
  if (existing) return existing;

  const pending = withFootprintSlot(() => fetchFootprint(pid)).then((bytes) => {
    footprintCache.set(pid, { bytes, ts: Date.now() });
    return bytes;
  }).finally(() => {
    footprintInFlight.delete(pid);
  });
  footprintInFlight.set(pid, pending);
  return pending;
}

async function fetchFootprint(pid: number): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync('vmmap', ['--summary', String(pid)], { timeout: FOOTPRINT_TIMEOUT_MS });
    const m = stdout.match(/^\s*Physical footprint:\s+([\d.]+[BKMGT]?)\s*$/m);
    return m ? parseTopMem(m[1]) : null;
  } catch {
    return null;
  }
}

// Run `vmmap --summary` on the top N PIDs (with caching) and replace their rough
// mem+cmprs estimate with the actual phys_footprint. Phys_footprint is what macOS
// jetsam/memory-pressure uses (and what the "Force Quit Applications" dialog
// reflects) — it includes resident, compressed, AND swapped-out dirty pages that
// top's MEM+CMPRS misses. Limited to top N because each vmmap call is expensive.
async function refineWithPhysFootprint<T extends ProcessGroup>(apps: T[], topN: number): Promise<T[]> {
  const allInstances = apps.flatMap((a) => a.instances.map((i) => ({ pid: i.pid, rss: i.rss })));
  const topPids = allInstances.sort((a, b) => b.rss - a.rss).slice(0, topN).map((i) => i.pid);

  const refined = new Map<number, number>();
  const uncachedCount = topPids.filter((pid) => {
    return !isFreshFootprint(footprintCache.get(pid), STATS_FOOTPRINT_CACHE_TTL_MS);
  }).length;
  let failures = 0;
  await Promise.all(topPids.map(async (pid) => {
    const bytes = await getPhysFootprint(pid, STATS_FOOTPRINT_CACHE_TTL_MS);
    if (bytes != null) {
      refined.set(pid, bytes);
    } else {
      failures++;
    }
  }));

  // Surface the silent-fallback failure mode: when every vmmap call failed, the
  // page would otherwise quietly show un-refined (inflated) RSS with no signal.
  if (uncachedCount > 0 && refined.size === 0) {
    console.warn(
      `[stats] phys_footprint refinement failed for all ${uncachedCount} PID(s) ` +
      `(vmmap timeout ${FOOTPRINT_TIMEOUT_MS}ms, concurrency ${FOOTPRINT_CONCURRENCY}); ` +
      `falling back to raw RSS — process memory may read high.`
    );
  } else if (failures > 0 && uncachedCount > 0) {
    console.warn(`[stats] phys_footprint refinement failed for ${failures}/${topPids.length} PID(s); those fall back to raw RSS.`);
  }

  if (refined.size === 0) return apps;

  return apps
    .map((app) => {
      const instances = app.instances.map((inst) => {
        const r = refined.get(inst.pid);
        return r != null ? { ...inst, rss: r, rss_human: formatBytes(r) } : inst;
      });
      const rss = instances.reduce((sum, i) => sum + i.rss, 0);
      return {
        ...app,
        rss,
        rss_human: formatBytes(rss),
        cpu: app.cpu,
        instances: instances.sort((a, b) => b.rss - a.rss),
      };
    })
    .sort((a, b) => b.rss - a.rss);
}

async function getSystemProcesses(
  rows: ProcessRow[],
  sessionPids: Map<number, SessionPidInfo>
): Promise<{ apps: ProcessGroup[]; total_rss: number; total_rss_human: string }> {
  const byPid = new Map<number, ProcessRow>();
  for (const row of rows) byPid.set(row.pid, row);

  const groups = new Map<string, { count: number; rss: number; cpu: number; instances: ProcessInstance[] }>();

  for (const row of rows) {
    const rss = row.mem + row.cmprs;
    if (rss === 0) continue;

    // Attribute the process to its outermost GUI app ancestor so iTerm tabs
    // (login → bash → claude/node) roll up under "iTerm", same as Chrome
    // helpers roll up under "Google Chrome". No .app ancestor → standalone.
    const rootApp = findRootAppName(row.pid, byPid);
    const procName = extractAppName(row.args);
    const name = rootApp || procName || `pid ${row.pid}`;

    const sess = findSessionAncestor(row.pid, byPid, sessionPids);
    const inst: ProcessInstance = {
      pid: row.pid, rss, rss_human: formatBytes(rss), cpu: row.cpu,
      ...(procName && procName !== name ? { name: procName } : {}),
      ...(sess ? { session_nickname: sess.nickname, session_id: sess.id } : {}),
    };

    const existing = groups.get(name);
    if (existing) {
      existing.count++;
      existing.rss += rss;
      existing.cpu += row.cpu;
      existing.instances.push(inst);
    } else {
      groups.set(name, { count: 1, rss, cpu: row.cpu, instances: [inst] });
    }
  }

  const rough: ProcessGroup[] = Array.from(groups.entries())
    .map(([name, g]) => ({
      name,
      count: g.count,
      rss: g.rss,
      rss_human: formatBytes(g.rss),
      cpu: Math.round(g.cpu * 10) / 10,
      instances: g.instances.sort((a, b) => b.rss - a.rss),
    }))
    .sort((a, b) => b.rss - a.rss)
    .slice(0, 25); // top 25

  // Refine the top 12 PIDs with vmmap to pick up swapped-out pages.
  const apps = await refineWithPhysFootprint(rough, 12);
  const total_rss = apps.reduce((sum, a) => sum + a.rss, 0);
  return { apps, total_rss, total_rss_human: formatBytes(total_rss) };
}

interface StatsQuery {
  project?: string;
  since?: string;
  until?: string;
  assistant?: string;
}

function parseUsageAssistant(value?: string): UsageAssistant | null {
  if (value === undefined || value === '') return 'claude-code';
  return value === 'claude-code' || value === 'codex-cli' ? value : null;
}

async function resolveProjectId(identifier: string): Promise<string | null> {
  // Try UUID first
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(identifier)) {
    const row = await querySingle<{ id: string }>('SELECT id FROM projects WHERE id = $1', [identifier]);
    return row?.id || null;
  }
  // Try handle
  const row = await querySingle<{ id: string }>('SELECT id FROM projects WHERE handle = $1', [identifier.toLowerCase()]);
  if (row) return row.id;
  // Try name
  const byName = await querySingle<{ id: string }>('SELECT id FROM projects WHERE LOWER(name) = LOWER($1)', [identifier]);
  return byName?.id || null;
}

interface ResolvedFilters {
  projectId: string | null;
  since?: string;
  until?: string;
  memoryWhere: string;
  memoryAnd: string;
  memoryParams: (string | Date)[];
}

async function buildFilters(query: StatsQuery): Promise<ResolvedFilters> {
  const { project, since, until } = query;
  let projectId: string | null = null;
  if (project) {
    projectId = await resolveProjectId(project);
  }

  const memoryFilters: string[] = [];
  const memoryParams: (string | Date)[] = [];
  let paramIdx = 1;

  if (projectId) {
    memoryFilters.push(`m.project_id = $${paramIdx}`);
    memoryParams.push(projectId);
    paramIdx++;
  }
  if (since) {
    memoryFilters.push(`m.created_at >= $${paramIdx}`);
    memoryParams.push(since);
    paramIdx++;
  }
  if (until) {
    memoryFilters.push(`m.created_at <= $${paramIdx}`);
    memoryParams.push(until);
    paramIdx++;
  }

  return {
    projectId,
    since,
    until,
    memoryWhere: memoryFilters.length > 0 ? `WHERE ${memoryFilters.join(' AND ')}` : '',
    memoryAnd: memoryFilters.length > 0 ? `AND ${memoryFilters.join(' AND ')}` : '',
    memoryParams,
  };
}

async function gatherOverview(f: ResolvedFilters) {
  const { projectId, since, until, memoryWhere, memoryAnd, memoryParams } = f;

  const [
    memoryCounts,
    byType,
    projectTotal,
    byProject,
    tagTotal,
    topTags,
    relationTotal,
    byRelationType,
    fileStats,
    dbSize,
    timeRange,
    staleTodos,
    orphanCount,
    connectedCount,
    pendingDecisions,
  ] = await Promise.all([
    querySingle<{ count: string }>(
      `SELECT COUNT(*) AS count FROM memories m ${memoryWhere}`,
      memoryParams
    ),
    query<{ type: string; count: string }>(
      `SELECT mt.name AS type, COUNT(m.id)::text AS count
       FROM memory_types mt
       LEFT JOIN memories m ON m.memory_type_id = mt.id ${memoryAnd}
       GROUP BY mt.name
       ORDER BY COUNT(m.id) DESC`,
      memoryParams
    ),
    querySingle<{ count: string }>('SELECT COUNT(*) AS count FROM projects'),
    query<{ id: string; handle: string; name: string; count: string }>(
      `SELECT p.id::text, p.handle, p.display_name AS name, COUNT(m.id)::text AS count
       FROM projects p
       LEFT JOIN memories m ON m.project_id = p.id ${memoryAnd}
       GROUP BY p.id, p.handle, p.display_name
       ORDER BY COUNT(m.id) DESC`,
      memoryParams
    ),
    querySingle<{ count: string }>(
      projectId
        ? `SELECT COUNT(DISTINCT t.id)::text AS count FROM tags t JOIN memory_tags mt ON mt.tag_id = t.id JOIN memories m ON m.id = mt.memory_id ${memoryWhere}`
        : 'SELECT COUNT(*) AS count FROM tags',
      projectId ? memoryParams : []
    ),
    query<{ name: string; count: string }>(
      `SELECT t.name, COUNT(mt.memory_id)::text AS count
       FROM tags t
       JOIN memory_tags mt ON mt.tag_id = t.id
       ${projectId || since || until ? 'JOIN memories m ON m.id = mt.memory_id' : ''}
       ${projectId || since || until ? memoryWhere.replace(/\bm\./g, 'm.') : ''}
       GROUP BY t.id, t.name
       ORDER BY COUNT(mt.memory_id) DESC
       LIMIT 10`,
      projectId || since || until ? memoryParams : []
    ),
    querySingle<{ count: string }>(
      projectId || since || until
        ? `SELECT COUNT(*)::text AS count FROM memory_relations mr
           JOIN memories m ON m.id = mr.source_memory_id ${memoryAnd}`
        : 'SELECT COUNT(*) AS count FROM memory_relations',
      projectId || since || until ? memoryParams : []
    ),
    query<{ type: string; count: string }>(
      projectId || since || until
        ? `SELECT mr.relation_type AS type, COUNT(*)::text AS count
           FROM memory_relations mr
           JOIN memories m ON m.id = mr.source_memory_id ${memoryAnd}
           GROUP BY mr.relation_type
           ORDER BY COUNT(*) DESC`
        : `SELECT relation_type AS type, COUNT(*)::text AS count
           FROM memory_relations
           GROUP BY relation_type
           ORDER BY COUNT(*) DESC`,
      projectId || since || until ? memoryParams : []
    ),
    querySingle<{ count: string; total_size: string }>(
      projectId
        ? `SELECT COUNT(*)::text AS count, COALESCE(SUM(size), 0)::text AS total_size FROM files WHERE project_id = $1`
        : 'SELECT COUNT(*)::text AS count, COALESCE(SUM(size), 0)::text AS total_size FROM files',
      projectId ? [projectId] : []
    ),
    querySingle<{ size: string }>(
      'SELECT pg_database_size(current_database())::text AS size'
    ),
    querySingle<{ oldest: string | null; newest: string | null }>(
      `SELECT MIN(m.created_at) AS oldest, MAX(m.created_at) AS newest FROM memories m ${memoryWhere}`,
      memoryParams
    ),
    // Health: stale assistant-todos (open > 30 days)
    querySingle<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM memories m
       JOIN memory_types mt ON m.memory_type_id = mt.id
       JOIN memory_type_statuses mts ON m.status_id = mts.id
       WHERE mt.name = 'assistant-todo'
         AND mts.status_value = 'open'
         AND m.created_at < NOW() - INTERVAL '30 days'
         ${projectId ? `AND m.project_id = $${1}` : ''}`,
      projectId ? [projectId] : []
    ),
    // Health: orphan memories (no relations)
    querySingle<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM memories m
       WHERE NOT EXISTS (
         SELECT 1 FROM memory_relations mr
         WHERE mr.source_memory_id = m.id OR mr.target_memory_id = m.id
       ) ${projectId ? `AND m.project_id = $1` : ''}`,
      projectId ? [projectId] : []
    ),
    // Health: memories with at least one relation
    querySingle<{ count: string }>(
      `SELECT COUNT(DISTINCT m.id)::text AS count FROM memories m
       JOIN memory_relations mr ON mr.source_memory_id = m.id OR mr.target_memory_id = m.id
       ${projectId ? `WHERE m.project_id = $1` : ''}`,
      projectId ? [projectId] : []
    ),
    // Health: pending decisions (proposed status)
    querySingle<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM memories m
       JOIN memory_types mt ON m.memory_type_id = mt.id
       JOIN memory_type_statuses mts ON m.status_id = mts.id
       WHERE mt.name = 'decision'
         AND mts.status_value = 'proposed'
         ${projectId ? `AND m.project_id = $1` : ''}`,
      projectId ? [projectId] : []
    ),
  ]);

  const dbSizeBytes = parseInt(dbSize?.size || '0', 10);
  const totalMemories = parseInt(memoryCounts?.count || '0', 10);

  return {
    memories: {
      total: totalMemories,
      by_type: byType.map((r) => ({ type: r.type, count: parseInt(r.count, 10) })),
      by_project: byProject.map((r) => ({
        id: r.id,
        handle: r.handle,
        name: r.name,
        count: parseInt(r.count, 10),
      })),
      oldest: timeRange?.oldest || null,
      newest: timeRange?.newest || null,
    },
    projects: {
      total: parseInt(projectTotal?.count || '0', 10),
    },
    tags: {
      total: parseInt(tagTotal?.count || '0', 10),
      top: topTags.map((r) => ({ name: r.name, count: parseInt(r.count, 10) })),
    },
    relations: {
      total: parseInt(relationTotal?.count || '0', 10),
      by_type: byRelationType.map((r) => ({ type: r.type, count: parseInt(r.count, 10) })),
    },
    files: {
      total: parseInt(fileStats?.count || '0', 10),
      total_size: parseInt(fileStats?.total_size || '0', 10),
    },
    database: {
      size: dbSizeBytes,
      size_human: formatBytes(dbSizeBytes),
    },
    health: {
      stale_todos: parseInt(staleTodos?.count || '0', 10),
      orphan_count: parseInt(orphanCount?.count || '0', 10),
      connected_count: parseInt(connectedCount?.count || '0', 10),
      pending_decisions: parseInt(pendingDecisions?.count || '0', 10),
      total_memories: totalMemories,
    },
  };
}

async function gatherMemoryAnalysis(f: ResolvedFilters) {
  const { projectId } = f;

  const [dailyCounts, statusBreakdownRows] = await Promise.all([
    // Memory Analysis: daily creation counts (last 270 days for ~38 weeks)
    query<{ date: string; count: string }>(
      `SELECT m.created_at::date::text AS date, COUNT(*)::text AS count
       FROM memories m
       WHERE m.created_at >= NOW() - INTERVAL '270 days'
         ${projectId ? `AND m.project_id = $1` : ''}
       GROUP BY m.created_at::date
       ORDER BY m.created_at::date`,
      projectId ? [projectId] : []
    ),
    // Memory Analysis: status breakdown for key types
    query<{ type: string; status: string; count: string }>(
      `SELECT mt.name AS type, mts.status_value AS status, COUNT(m.id)::text AS count
       FROM memories m
       JOIN memory_types mt ON m.memory_type_id = mt.id
       JOIN memory_type_statuses mts ON m.status_id = mts.id
       WHERE mt.name IN ('assistant-todo', 'user-todo', 'decision', 'pattern', 'context', 'assistant-rule')
         ${projectId ? `AND m.project_id = $1` : ''}
       GROUP BY mt.name, mts.status_value, mts.sort_order
       ORDER BY mt.name, mts.sort_order`,
      projectId ? [projectId] : []
    ),
  ]);

  const grouped: Record<string, { status: string; count: number }[]> = {};
  for (const row of statusBreakdownRows) {
    if (!grouped[row.type]) grouped[row.type] = [];
    grouped[row.type].push({ status: row.status, count: parseInt(row.count, 10) });
  }

  return {
    daily_counts: dailyCounts.map((r) => ({ date: r.date, count: parseInt(r.count, 10) })),
    status_breakdown: Object.entries(grouped).map(([type, statuses]) => ({
      type,
      total: statuses.reduce((s, r) => s + r.count, 0),
      statuses,
    })),
  };
}

async function computeSystem() {
  const [rows, sessionPids] = await Promise.all([
    gatherProcessRows().catch(() => [] as ProcessRow[]),
    getActiveSessionPidMap(),
  ]);
  pruneFootprintCache(rows);
  const [processes, system_processes] = await Promise.all([
    getKhefProcesses(rows, sessionPids).catch(() => ({ processes: [] as ProcessGroup[], total_rss: 0, total_rss_human: '0 B' })),
    getSystemProcesses(rows, sessionPids).catch(() => ({ apps: [] as ProcessGroup[], total_rss: 0, total_rss_human: '0 B' })),
  ]);
  return { processes, system_processes };
}

let systemInFlight: ReturnType<typeof computeSystem> | null = null;

function gatherSystem() {
  if (!systemInFlight) {
    systemInFlight = computeSystem().finally(() => {
      systemInFlight = null;
    });
  }
  return systemInFlight;
}

const statsRoutes: FastifyPluginAsync = async (fastify) => {
  // Aggregate: everything in one response. Kept for MCP (`get_stats`) and
  // stats.test.ts. New UI code uses the per-tab sub-routes below.
  fastify.get<{ Querystring: StatsQuery }>('/', async (request) => {
    const filters = await buildFilters(request.query);
    const [overview, memory_analysis, claude_usage, system] = await Promise.all([
      gatherOverview(filters),
      gatherMemoryAnalysis(filters),
      gatherUsage(filters),
      gatherSystem(),
    ]);
    return {
      ...overview,
      memory_analysis,
      claude_usage,
      ...system,
    };
  });

  fastify.get<{ Querystring: StatsQuery }>('/overview', async (request) => {
    const filters = await buildFilters(request.query);
    return gatherOverview(filters);
  });

  fastify.get<{ Querystring: StatsQuery }>('/memory', async (request) => {
    const filters = await buildFilters(request.query);
    return gatherMemoryAnalysis(filters);
  });

  fastify.get<{ Querystring: StatsQuery }>('/usage', async (request, reply) => {
    const assistant = parseUsageAssistant(request.query.assistant);
    if (!assistant) {
      return reply.status(400).send({ error: 'assistant must be claude-code or codex-cli' });
    }
    const filters = await buildFilters(request.query);
    return gatherUsage(filters, assistant);
  });

  fastify.get<{ Querystring: { assistant?: string } }>('/usage/today', async (request, reply) => {
    const assistant = parseUsageAssistant(request.query.assistant);
    if (!assistant) {
      return reply.status(400).send({ error: 'assistant must be claude-code or codex-cli' });
    }
    return getTodayUsage(new Date(), assistant);
  });

  fastify.get('/system', async () => {
    return gatherSystem();
  });

  // Signal an arbitrary system process shown on the Stats page. The PID comes
  // from the client, so killProcess re-verifies it server-side — see the guard
  // notes in services/process-kill.ts.
  fastify.post<{
    Params: { pid: string };
    Body: { signal?: string; name?: string };
  }>('/processes/:pid/kill', async (request, reply) => {
    const pid = Number.parseInt(request.params.pid, 10);
    if (!Number.isInteger(pid) || pid <= 0) {
      return reply.status(400).send({ error: 'Invalid pid' });
    }

    const signal = request.body?.signal ?? 'SIGTERM';
    if (signal !== 'SIGTERM' && signal !== 'SIGKILL') {
      return reply.status(400).send({ error: "signal must be 'SIGTERM' or 'SIGKILL'" });
    }

    const { killProcess } = await import('../services/process-kill');
    const result = await killProcess(pid, signal, request.body?.name);
    if (result.killed) return result;

    // 404 for a process that is simply gone; 409 for a refusal the caller
    // could act on (protected pid, recycled pid); 500 for a failed signal.
    const status =
      result.reason === 'not-alive' ? 404 : result.reason === 'signal-failed' ? 500 : 409;
    return reply.status(status).send({ error: result.message ?? 'Kill failed', ...result });
  });
};

// ── Claude Usage ─────────────────────────────────────────────────────

async function gatherUsage(f: ResolvedFilters, assistant: UsageAssistant = 'claude-code') {
  const { projectId, since, until } = f;
  const filters: string[] = [];
  const params: (string | Date)[] = [assistant];
  let idx = 2;

  if (projectId) {
    filters.push(`s.project_id = $${idx}`);
    params.push(projectId);
    idx++;
  }
  if (since) {
    filters.push(`s.started_at >= $${idx}`);
    params.push(since);
    idx++;
  }
  if (until) {
    filters.push(`s.started_at <= $${idx}`);
    params.push(until);
    idx++;
  }

  const assistantOnly = `s.assistant_id = (SELECT id FROM assistants WHERE handle = $1)`;
  // Only count selected-assistant sessions that have usage data.
  const usageFilter = filters.length > 0
    ? `WHERE ${assistantOnly} AND (s.total_input_tokens > 0 OR s.total_output_tokens > 0) AND ${filters.join(' AND ')}`
    : `WHERE ${assistantOnly} AND (s.total_input_tokens > 0 OR s.total_output_tokens > 0)`;

  const [totals, byModel, byProject, weeklyUsage, recentSessions] = await Promise.all([
    // Totals
    querySingle<{
      total_sessions: string;
      total_input: string;
      total_output: string;
      total_cache_creation: string;
      total_cache_read: string;
    }>(`SELECT
        COUNT(*)::text AS total_sessions,
        COALESCE(SUM(total_input_tokens), 0)::text AS total_input,
        COALESCE(SUM(total_output_tokens), 0)::text AS total_output,
        COALESCE(SUM(total_cache_creation_tokens), 0)::text AS total_cache_creation,
        COALESCE(SUM(total_cache_read_tokens), 0)::text AS total_cache_read
      FROM sessions s
      ${usageFilter}`, params),

    // By model (only sessions with usage data)
    query<{ model: string; session_count: string; total_tokens: string;
      total_input: string; total_output: string; total_cache_read: string; total_cache_creation: string }>(`
      SELECT
        COALESCE(s.model, 'unknown') AS model,
        COUNT(*)::text AS session_count,
        (COALESCE(SUM(s.total_input_tokens), 0) + COALESCE(SUM(s.total_output_tokens), 0))::text AS total_tokens,
        COALESCE(SUM(s.total_input_tokens), 0)::text AS total_input,
        COALESCE(SUM(s.total_output_tokens), 0)::text AS total_output,
        COALESCE(SUM(s.total_cache_read_tokens), 0)::text AS total_cache_read,
        COALESCE(SUM(s.total_cache_creation_tokens), 0)::text AS total_cache_creation
      FROM sessions s
      ${usageFilter}
      GROUP BY s.model
      ORDER BY SUM(s.total_input_tokens) + SUM(s.total_output_tokens) DESC`, params),

    // By project
    query<{ project_id: string | null; project_handle: string; project_name: string; model: string; session_count: string; total_tokens: string;
      total_input: string; total_output: string; total_cache_read: string; total_cache_creation: string }>(`
      SELECT
        p.id::text AS project_id,
        COALESCE(p.handle, 'unlinked') AS project_handle,
        COALESCE(p.display_name, p.name, 'Unlinked') AS project_name,
        COALESCE(s.model, 'unknown') AS model,
        COUNT(*)::text AS session_count,
        (COALESCE(SUM(s.total_input_tokens), 0) + COALESCE(SUM(s.total_output_tokens), 0))::text AS total_tokens,
        COALESCE(SUM(s.total_input_tokens), 0)::text AS total_input,
        COALESCE(SUM(s.total_output_tokens), 0)::text AS total_output,
        COALESCE(SUM(s.total_cache_read_tokens), 0)::text AS total_cache_read,
        COALESCE(SUM(s.total_cache_creation_tokens), 0)::text AS total_cache_creation
      FROM sessions s
      LEFT JOIN projects p ON s.project_id = p.id
      ${usageFilter}
      GROUP BY p.id, p.handle, p.display_name, p.name, s.model
      ORDER BY SUM(s.total_input_tokens) + SUM(s.total_output_tokens) DESC`, params),

    // Weekly usage (last 12 weeks)
    query<{ week: string; input_tokens: string; output_tokens: string; cache_read_tokens: string }>(`
      SELECT
        date_trunc('week', s.started_at)::date::text AS week,
        COALESCE(SUM(s.total_input_tokens), 0)::text AS input_tokens,
        COALESCE(SUM(s.total_output_tokens), 0)::text AS output_tokens,
        COALESCE(SUM(s.total_cache_read_tokens), 0)::text AS cache_read_tokens
      FROM sessions s
      ${usageFilter}
        AND s.started_at >= NOW() - INTERVAL '12 weeks'
      GROUP BY date_trunc('week', s.started_at)
      ORDER BY week`, params),

    // Recent sessions
    query<{
      nickname: string | null; project_handle: string | null; project_name: string | null;
      model: string | null; message_count: string; total_input: string; total_output: string;
      context_window_tokens: string | null;
      started_at: string | null; ended_at: string | null;
    }>(`
      SELECT
        s.nickname,
        p.handle AS project_handle,
        COALESCE(p.display_name, p.name) AS project_name,
        s.model,
        COALESCE(s.message_count, 0)::text AS message_count,
        COALESCE(s.total_input_tokens, 0)::text AS total_input,
        COALESCE(s.total_output_tokens, 0)::text AS total_output,
        s.context_window_tokens::text AS context_window_tokens,
        s.started_at::text,
        s.ended_at::text
      FROM sessions s
      LEFT JOIN projects p ON s.project_id = p.id
      ${usageFilter}
      ORDER BY s.started_at DESC
      LIMIT 10`, params),
  ]);

  const kdagFilters = ['u.assistant_handle = $1'];
  const kdagParams: (string | Date)[] = [assistant];
  if (projectId) {
    kdagParams.push(projectId);
    kdagFilters.push(`u.project_id = $${kdagParams.length}`);
  }
  if (since) {
    kdagParams.push(since);
    kdagFilters.push(`u.recorded_at >= $${kdagParams.length}`);
  }
  if (until) {
    kdagParams.push(until);
    kdagFilters.push(`u.recorded_at <= $${kdagParams.length}`);
  }
  const kdagWhere = `WHERE ${kdagFilters.join(' AND ')}`;
  type KdagUsageRow = {
    project_id: string | null; project_handle: string; project_name: string;
    model: string; total_input: string; total_output: string;
    total_cache_creation: string; total_cache_read: string;
  };
  const [kdagUsage, kdagWeekly] = await Promise.all([
    query<KdagUsageRow>(`
      SELECT u.project_id::text, COALESCE(p.handle, 'unlinked') AS project_handle,
        COALESCE(p.display_name, p.name, 'Unlinked') AS project_name, u.model,
        SUM(u.input_tokens)::text AS total_input,
        SUM(u.output_tokens)::text AS total_output,
        SUM(u.cache_creation_tokens)::text AS total_cache_creation,
        SUM(u.cache_read_tokens)::text AS total_cache_read
      FROM kdag.prompt_usage u
      LEFT JOIN projects p ON p.id = u.project_id
      ${kdagWhere}
      GROUP BY u.project_id, p.handle, p.display_name, p.name, u.model`, kdagParams),
    query<{ week: string; input_tokens: string; output_tokens: string; cache_read_tokens: string }>(`
      SELECT date_trunc('week', u.recorded_at)::date::text AS week,
        SUM(u.input_tokens)::text AS input_tokens,
        SUM(u.output_tokens)::text AS output_tokens,
        SUM(u.cache_read_tokens)::text AS cache_read_tokens
      FROM kdag.prompt_usage u
      ${kdagWhere} AND u.recorded_at >= NOW() - INTERVAL '12 weeks'
      GROUP BY date_trunc('week', u.recorded_at)`, kdagParams),
  ]);

  const totalInput = parseInt(totals?.total_input || '0', 10) + kdagUsage.reduce((sum, r) => sum + parseInt(r.total_input, 10), 0);
  const totalOutput = parseInt(totals?.total_output || '0', 10) + kdagUsage.reduce((sum, r) => sum + parseInt(r.total_output, 10), 0);
  const totalCacheCreation = parseInt(totals?.total_cache_creation || '0', 10) + kdagUsage.reduce((sum, r) => sum + parseInt(r.total_cache_creation, 10), 0);
  const totalCacheRead = parseInt(totals?.total_cache_read || '0', 10) + kdagUsage.reduce((sum, r) => sum + parseInt(r.total_cache_read, 10), 0);

  const cacheHitRate = (totalInput + totalCacheRead + totalCacheCreation) > 0
    ? totalCacheRead / (totalInput + totalCacheRead + totalCacheCreation)
    : 0;

  const unpriced = new Map<string, UnpricedUsageModel>();
  let estimatedCost = 0;
  const modelTotals = new Map<string, { session_count: number; input: number; output: number; cacheRead: number; cacheCreate: number }>();
  for (const r of [...byModel, ...kdagUsage]) {
    const current = modelTotals.get(r.model) ?? { session_count: 0, input: 0, output: 0, cacheRead: 0, cacheCreate: 0 };
    current.session_count += 'session_count' in r ? parseInt(r.session_count, 10) : 0;
    current.input += parseInt(r.total_input, 10);
    current.output += parseInt(r.total_output, 10);
    current.cacheRead += parseInt(r.total_cache_read, 10);
    current.cacheCreate += parseInt(r.total_cache_creation, 10);
    modelTotals.set(r.model, current);
  }
  const modelRows = [...modelTotals].map(([model, counts]) => {
    const { input, output, cacheRead, cacheCreate } = counts;
    const estimate = estimateCostWithStatus(model, input, output, cacheRead, cacheCreate);
    estimatedCost += estimate.cost;
    if (!estimate.priced) {
      unpriced.set(model, {
        model,
        input_tokens: input,
        output_tokens: output,
        cache_read_tokens: cacheRead,
        cache_creation_tokens: cacheCreate,
      });
    }
    return {
      model,
      session_count: counts.session_count,
      total_tokens: input + output,
      estimated_cost: Math.round(estimate.cost * 100) / 100,
      priced: estimate.priced,
    };
  });

  const projects = new Map<string, {
    id: string | null;
    project: string;
    name: string;
    session_count: number;
    total_tokens: number;
    estimated_cost: number;
    estimated_cost_complete: boolean;
  }>();
  for (const row of byProject) {
    const input = parseInt(row.total_input, 10);
    const output = parseInt(row.total_output, 10);
    const cacheRead = parseInt(row.total_cache_read, 10);
    const cacheCreate = parseInt(row.total_cache_creation, 10);
    const estimate = estimateCostWithStatus(row.model, input, output, cacheRead, cacheCreate);
    const key = row.project_id ?? 'unlinked';
    const project = projects.get(key) ?? {
      id: row.project_id,
      project: row.project_handle,
      name: row.project_name,
      session_count: 0,
      total_tokens: 0,
      estimated_cost: 0,
      estimated_cost_complete: true,
    };
    project.session_count += parseInt(row.session_count, 10);
    project.total_tokens += parseInt(row.total_tokens, 10);
    project.estimated_cost += estimate.cost;
    project.estimated_cost_complete &&= estimate.priced;
    projects.set(key, project);
  }
  for (const row of kdagUsage) {
    const key = row.project_id ?? 'unlinked';
    const project = projects.get(key) ?? {
      id: row.project_id,
      project: row.project_handle,
      name: row.project_name,
      session_count: 0,
      total_tokens: 0,
      estimated_cost: 0,
      estimated_cost_complete: true,
    };
    const input = parseInt(row.total_input, 10);
    const output = parseInt(row.total_output, 10);
    const cacheRead = parseInt(row.total_cache_read, 10);
    const cacheCreate = parseInt(row.total_cache_creation, 10);
    const estimate = estimateCostWithStatus(row.model, input, output, cacheRead, cacheCreate);
    project.total_tokens += input + output;
    project.estimated_cost += estimate.cost;
    project.estimated_cost_complete &&= estimate.priced;
    projects.set(key, project);
  }
  const weeklyTotals = new Map<string, { week: string; input_tokens: number; output_tokens: number; cache_read_tokens: number }>();
  for (const row of [...weeklyUsage, ...kdagWeekly]) {
    const week = weeklyTotals.get(row.week) ?? { week: row.week, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 };
    week.input_tokens += parseInt(row.input_tokens, 10);
    week.output_tokens += parseInt(row.output_tokens, 10);
    week.cache_read_tokens += parseInt(row.cache_read_tokens, 10);
    weeklyTotals.set(row.week, week);
  }

  return {
    assistant,
    assistant_label: assistant === 'codex-cli' ? 'Codex' : 'Claude',
    total_sessions: parseInt(totals?.total_sessions || '0', 10),
    total_input_tokens: totalInput,
    total_output_tokens: totalOutput,
    total_cache_creation_tokens: totalCacheCreation,
    total_cache_read_tokens: totalCacheRead,
    cache_hit_rate: Math.round(cacheHitRate * 100) / 100,
    estimated_cost: Math.round(estimatedCost * 100) / 100,
    estimated_cost_complete: unpriced.size === 0,
    unpriced_models: [...unpriced.values()],
    by_model: modelRows,
    by_project: [...projects.values()]
      .map((project) => ({ ...project, estimated_cost: Math.round(project.estimated_cost * 100) / 100 }))
      .sort((a, b) => b.total_tokens - a.total_tokens)
      .slice(0, 10),
    weekly_usage: [...weeklyTotals.values()].sort((a, b) => a.week.localeCompare(b.week)),
    recent_sessions: recentSessions.map((r) => ({
      nickname: r.nickname,
      project: r.project_handle,
      project_name: r.project_name,
      model: r.model,
      messages: parseInt(r.message_count, 10),
      total_input: parseInt(r.total_input, 10),
      total_output: parseInt(r.total_output, 10),
      context_window_tokens: r.context_window_tokens ? parseInt(r.context_window_tokens, 10) : null,
      // Resolved server-side so the UI does not keep its own copy of the
      // model-to-window table. The UI's copy had drifted and went null for
      // Opus 5 and Fable, hiding the context percentage for those sessions.
      context_window_max: getContextWindowSize(
        r.model,
        r.context_window_tokens ? parseInt(r.context_window_tokens, 10) : 0,
      ),
      started_at: r.started_at,
      ended_at: r.ended_at,
    })),
  };
}

export default statsRoutes;
