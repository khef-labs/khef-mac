import { LED_TEAMS_SQL, type LedTeam } from './session-teams';
/**
 * Active session detection service.
 *
 * Detects Claude Code sessions that are "open in a terminal" using a
 * three-tier approach:
 *
 * Tier 1 — PID liveness (most reliable):
 *   The UserPromptSubmit hook sends $PPID (the Claude process PID) via
 *   the heartbeat endpoint. The background scanner validates PIDs with
 *   kill(pid, 0) — instant and works for idle sessions.
 *
 * Tier 2 — fuser on task dirs (hookless fallback):
 *   Claude Code holds ~/.claude/tasks/<sessionId>/ directories open.
 *   Not all sessions create task dirs, but those that do get detected
 *   without hook setup.
 *
 * Tier 3 — JSONL mtime heuristic (lowest confidence):
 *   Sessions without a PID or task dir are detected if their .jsonl
 *   transcript file was modified recently. Less reliable for idle sessions.
 *
 * All runtime state (status, pid, terminal_session_id, last_seen_at) is
 * stored directly on the `sessions` table alongside synced content data.
 */

import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { PoolClient } from 'pg';
import { query, querySingle, getClient } from '../db/client';
import pool from '../db/client';
import { logger } from '../lib/logger';
import { MESSAGES_SINCE_COMPACTION_SQL } from './session-metrics';
import { uniqueNickname, type LengthConstraints } from './nickname-generator';
import { listDaemonPtyPids } from './pty-daemon';
import {
  readCodexSessionMeta,
  readClaudeAgentName,
  syncOneSessionFile,
  loadSessionProjectMap,
  type CodexSessionMeta,
} from './session-sync';
import {
  getSessionIdentityScopeByName,
  SessionIdentityValidationError,
} from './session-identities';

const log = logger.child({ component: 'active-sessions' });

const TASKS_DIR = path.join(os.homedir(), '.claude', 'tasks');
const PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');

// ── Nickname Generation ──────────────────────────────────────────────

const DEFAULT_STALE_DAYS = 7;

/**
 * How long a reported voice-reply capability stays live without being renewed.
 *
 * Three missed reports against a 30s renewal cadence. Changing either without
 * the other breaks the relationship: a TTL below 2x the cadence would lapse on
 * a single dropped report, and one far above it would keep advertising long
 * after the hooks stopped working.
 *
 * NOTHING RENEWS THIS YET. The reporter that does is a separate change; until
 * it lands, no session ever advertises the capability and every read is null —
 * the fail-closed default. This constant authorises nothing on its own.
 *
 * The lease is renewed by that reporter and nothing else — deliberately
 * independent of user activity. Two earlier justifications for a 15-minute
 * value were WRONG, and are recorded so they are not re-derived:
 *
 *  - "Matches exchange expiry, so a capability cannot outlive the wait it
 *    authorises." It cannot hold: one advertised at T+14:59 authorises a
 *    15-minute exchange that outlives the lease by nearly its full duration.
 *  - "Hooks renew on every prompt." That is a usage pattern, not a cadence. A
 *    healthy but idle session would expire, and because the Voice client
 *    refuses to send when the capability is absent, there would be no way to
 *    produce the prompt that renews it — a deadlock.
 */
export const VOICE_REPLY_CAPABILITY_TTL_MS = 90 * 1000;

/**
 * The capability as the API reports it, or null when absent or lapsed.
 *
 * Centralised so the freshness rule is stated once. Every reader must go
 * through this rather than testing the columns directly — a caller that checks
 * `voice_reply_version IS NOT NULL` alone would resurrect an expired capability.
 */
export function voiceReplyCapability(
  version: number | null | undefined,
  seenAt: Date | string | null | undefined,
  now: number = Date.now(),
  /**
   * Lease length. Injectable so the lease ARITHMETIC can be tested against the
   * intended cadence while the module constant is still a placeholder —
   * otherwise those tests would have to be rewritten when it changes, which is
   * how a test ends up asserting whatever the code currently does.
   */
  ttlMs: number = VOICE_REPLY_CAPABILITY_TTL_MS,
): { version: number; signal: string } | null {
  if (version == null || seenAt == null) return null;
  // Validated HERE, not only at the route: this is the single read path, so a
  // nonsense version stored by any other caller still fails closed. Version 0
  // previously round-tripped and reported as capable.
  if (!Number.isInteger(version) || version < 1) return null;
  const seen = seenAt instanceof Date ? seenAt.getTime() : new Date(seenAt).getTime();
  if (!Number.isFinite(seen)) return null;
  // `>=`, not `>`: a lease of exactly TTL milliseconds is EXPIRED. With `>` the
  // boundary instant stayed live, which makes "three missed reports" mean three
  // missed reports plus one millisecond and leaves the exact boundary untested
  // in both directions.
  if (now - seen >= ttlMs) return null;
  return { version, signal: 'prompt-stop-hooks' };
}

/**
 * Pick a random nickname not currently used by any active session.
 * Reads preferred names and stale threshold from settings.
 *
 * A nickname is considered free if the session holding it:
 *  - hasn't heartbeated in staleDays (configurable, default 7), or
 *  - has a JSONL file that no longer exists on disk (not resumable)
 */
async function generateNickname(): Promise<string> {
  const [used, prefRow, staleDaysRow, minLenRow, maxLenRow] = await Promise.all([
    query<{ nickname: string; last_seen_at: Date; file_path: string | null }>(
      `SELECT nickname, last_seen_at, file_path FROM sessions
       WHERE nickname IS NOT NULL AND status = 'active'`
    ),
    querySingle<{ value: string }>(
      "SELECT value FROM settings WHERE key = 'nicknames.preferred'"
    ),
    querySingle<{ value: string }>(
      "SELECT value FROM settings WHERE key = 'nicknames.staleDays'"
    ),
    querySingle<{ value: string }>(
      "SELECT value FROM settings WHERE key = 'nicknames.minLength'"
    ),
    querySingle<{ value: string }>(
      "SELECT value FROM settings WHERE key = 'nicknames.maxLength'"
    ),
  ]);

  const staleDays = staleDaysRow?.value ? parseInt(staleDaysRow.value, 10) || DEFAULT_STALE_DAYS : DEFAULT_STALE_DAYS;
  const staleThreshold = Date.now() - staleDays * 86400000;

  const usedSet = new Set<string>();
  for (const row of used) {
    // Free nicknames from stale sessions
    if (row.last_seen_at && new Date(row.last_seen_at).getTime() < staleThreshold) continue;
    // Free nicknames from non-resumable sessions (transcript deleted)
    if (row.file_path && !fs.existsSync(row.file_path)) continue;
    usedSet.add(row.nickname);
  }

  let preferredNames: string[] | undefined;
  if (prefRow?.value) {
    try {
      const parsed = JSON.parse(prefRow.value);
      if (Array.isArray(parsed)) preferredNames = parsed.filter((v: unknown) => typeof v === 'string' && v.trim());
    } catch { /* ignore malformed JSON */ }
  }

  const lengthConstraints: LengthConstraints = {
    minLength: minLenRow?.value ? parseInt(minLenRow.value, 10) || 0 : 0,
    maxLength: maxLenRow?.value ? parseInt(maxLenRow.value, 10) || 0 : 0,
  };

  return uniqueNickname(usedSet, preferredNames, lengthConstraints);
}

const SCAN_INTERVAL_MS = 10_000;
const FUSER_INTERVAL_MS = 60_000; // fuser is expensive (48+ subprocess spawns); run less often
const FUSER_CONCURRENCY = 4;
const MTIME_THRESHOLD_MS = 2 * 60 * 1000; // 2 minutes

let scannerInterval: ReturnType<typeof setInterval> | null = null;
let lastFuserScanMs = 0;
let scanCycleInFlight = false;

export interface ActiveSession {
  session_id: string;
  file_path: string;
  pid: number | null;
  project_dir: string | null;
  assistant: string;
}

export interface ActiveSessionRow {
  id: string;
  assistant_id: string;
  assistant_handle: string;
  assistant_name: string;
  project_id: string | null;
  project_handle: string | null;
  project_name: string | null;
  project_display_name: string | null;
  file_path: string;
  project_dir: string | null;
  pid: number | null;
  status: string;
  last_seen_at: Date;
  first_seen_at: Date;
  created_at: Date;
  updated_at: Date;
  // Direct columns on sessions (previously joined)
  name: string | null;
  summary: string | null;
  message_count: number | null;
  messages_since_compaction: number | null;
  started_at: Date | null;
  ended_at: Date | null;
  model: string | null;
  current_model: string | null;
  reasoning_effort: string | null;
  context_window_tokens: string | null;
  nickname: string | null;
  led_teams: LedTeam[];
  terminal_session_id: string | null;
  // Voice-reply capability as last advertised by this session's hooks. Both
  // are needed: the version alone does not establish that it is still live.
  voice_reply_version?: number | null;
  voice_reply_seen_at?: Date | null;
  summary_updated_at?: Date | null;
  // Runtime augmentation by getCachedActiveSessionsWithLiveness — true when
  // the row's pid matches a process currently owned by the local PTY daemon
  // (i.e. an in-browser session, not an external iTerm/Codex instance).
  pid_is_self?: boolean;
}

// ── OS Scanning ──────────────────────────────────────────────────────

/**
 * Check if a PID is still alive using signal 0 (no signal sent).
 */
function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Check a single task directory with fuser.
 * Returns the PID holding the directory open, or null.
 */
function fuserCheck(dirPath: string): Promise<number | null> {
  return new Promise((resolve) => {
    execFile('fuser', [dirPath], { timeout: 5000 }, (_err, stdout) => {
      const match = stdout?.toString().match(/(\d+)/);
      resolve(match ? parseInt(match[1], 10) : null);
    });
  });
}

/**
 * Scan all task directories for open handles.
 * Returns a map of task UUID → PID.
 */
export async function scanTaskDirs(
  tasksDir = TASKS_DIR,
  check: (dirPath: string) => Promise<number | null> = fuserCheck
): Promise<Map<string, number>> {
  if (!fs.existsSync(tasksDir)) return new Map();

  let entries: { uuid: string; dirPath: string }[];
  try {
    entries = fs.readdirSync(tasksDir, { withFileTypes: true })
      .filter(e => e.isDirectory())
      .map(e => ({ uuid: e.name, dirPath: path.join(tasksDir, e.name, '/') }));
  } catch {
    return new Map();
  }

  if (entries.length === 0) return new Map();

  const results = new Map<string, number>();
  let cursor = 0;
  async function worker() {
    while (cursor < entries.length) {
      const { uuid, dirPath } = entries[cursor++];
      const pid = await check(dirPath);
      if (pid) results.set(uuid, pid);
    }
  }
  await Promise.all(Array.from({ length: Math.min(FUSER_CONCURRENCY, entries.length) }, () => worker()));

  return results;
}

/**
 * Scan all project directories for .jsonl files with recent mtime.
 * Returns sessions whose transcript was modified within MTIME_THRESHOLD_MS.
 */
function scanByMtime(): { session_id: string; file_path: string; project_dir: string }[] {
  if (!fs.existsSync(PROJECTS_DIR)) return [];

  const results: { session_id: string; file_path: string; project_dir: string }[] = [];
  const now = Date.now();

  try {
    const projectDirs = fs.readdirSync(PROJECTS_DIR, { withFileTypes: true })
      .filter(e => e.isDirectory());

    for (const dir of projectDirs) {
      const dirPath = path.join(PROJECTS_DIR, dir.name);
      try {
        const files = fs.readdirSync(dirPath).filter(f => f.endsWith('.jsonl'));
        for (const file of files) {
          const filePath = path.join(dirPath, file);
          try {
            const stat = fs.statSync(filePath);
            if (now - stat.mtimeMs < MTIME_THRESHOLD_MS) {
              results.push({
                session_id: file.replace('.jsonl', ''),
                file_path: filePath,
                project_dir: dir.name,
              });
            }
          } catch { /* stat failed, skip */ }
        }
      } catch { /* readdir failed, skip */ }
    }
  } catch { /* top-level readdir failed */ }

  return results;
}

/**
 * Find the .jsonl session file for a given session UUID.
 */
function findSessionFile(sessionId: string): { filePath: string; projectDir: string } | null {
  if (!fs.existsSync(PROJECTS_DIR)) return null;

  try {
    const projectDirs = fs.readdirSync(PROJECTS_DIR, { withFileTypes: true })
      .filter(e => e.isDirectory());

    for (const dir of projectDirs) {
      const candidate = path.join(PROJECTS_DIR, dir.name, `${sessionId}.jsonl`);
      if (fs.existsSync(candidate)) {
        return { filePath: candidate, projectDir: dir.name };
      }
    }
  } catch { /* skip */ }

  return null;
}

/**
 * Three-tier scan for active sessions.
 *
 * 1. PID-registered sessions (from heartbeats): validate with kill -0
 * 2. fuser on task dirs: discover sessions with open handles
 * 3. mtime on .jsonl files: catch recently-active sessions without PIDs
 */
export async function scanActiveSessions(opts?: { forceFuser?: boolean }): Promise<ActiveSession[]> {
  const seen = new Set<string>();
  const sessions: ActiveSession[] = [];

  try {
    // Tier 1: Validate PIDs of heartbeat-registered sessions
    // DISTINCT ON (pid) keeps only the most recent session per PID,
    // so /clear transitions (same PID, new session) don't show both.
    // Uses statement_timeout to fail fast if DB is unresponsive (e.g. after sleep/wake).
    const client = await getClient();
    let registered: { session_id: string; pid: number; file_path: string; project_dir: string | null; assistant: string }[];
    try {
      await client.query('SET LOCAL statement_timeout = 5000');
      const result = await client.query(
        `SELECT DISTINCT ON (s.pid)
           s.id AS session_id,
           s.pid,
           s.file_path,
           s.project_dir,
           a.handle as assistant
         FROM sessions s
         JOIN assistants a ON a.id = s.assistant_id
         WHERE s.status = 'active'
           AND s.pid IS NOT NULL
           AND (
             (a.handle = 'claude-code' AND s.file_path LIKE $1)
             OR (a.handle = 'codex-cli' AND s.file_path LIKE $2)
             OR a.handle NOT IN ('claude-code', 'codex-cli')
           )
         ORDER BY s.pid, s.last_seen_at DESC`,
        [`${PROJECTS_DIR}/%`, `${path.join(os.homedir(), '.codex', 'sessions')}/%`]
      );
      registered = result.rows;
    } finally {
      client.release();
    }

    for (const row of registered) {
      if (isPidAlive(row.pid)) {
        sessions.push({
          session_id: row.session_id,
          file_path: row.file_path,
          pid: row.pid,
          project_dir: row.project_dir,
          assistant: row.assistant,
        });
        seen.add(`${row.assistant}:${row.session_id}`);
      }
    }

    // Tier 2: fuser on task dirs (expensive — throttled unless forced)
    const now = Date.now();
    const runFuser = opts?.forceFuser || now - lastFuserScanMs >= FUSER_INTERVAL_MS;
    const fuserMap = runFuser ? await scanTaskDirs() : new Map<string, number>();
    if (runFuser) lastFuserScanMs = now;
    for (const [sessionId, pid] of fuserMap) {
      const seenKey = `claude-code:${sessionId}`;
      if (seen.has(seenKey)) continue;
      const fileInfo = findSessionFile(sessionId);
      sessions.push({
        session_id: sessionId,
        file_path: fileInfo?.filePath ?? '',
        pid,
        project_dir: fileInfo?.projectDir ?? null,
        assistant: 'claude-code',
      });
      seen.add(seenKey);
    }

    // Tier 3: mtime heuristic
    const mtimeActive = scanByMtime();
    for (const entry of mtimeActive) {
      const seenKey = `claude-code:${entry.session_id}`;
      if (seen.has(seenKey)) continue;
      sessions.push({
        session_id: entry.session_id,
        file_path: entry.file_path,
        pid: null,
        project_dir: entry.project_dir,
        assistant: 'claude-code',
      });
      seen.add(seenKey);
    }
  } catch (err) {
    log.warn({ err }, 'Failed to scan for active sessions');
  }

  return sessions;
}

/**
 * Check if a single session is currently active by its session UUID.
 */
export async function isSessionAlive(sessionId: string): Promise<{ alive: boolean; pid?: number }> {
  // Check DB for known PID first
  const row = await querySingle<{ pid: number | null }>(
    `SELECT pid FROM sessions WHERE id = $1 AND status = 'active'`,
    [sessionId]
  );

  if (row?.pid && isPidAlive(row.pid)) {
    return { alive: true, pid: row.pid };
  }

  // Fallback: fuser on task dir
  const taskDir = path.join(TASKS_DIR, sessionId, '/');
  if (fs.existsSync(taskDir)) {
    const pid = await fuserCheck(taskDir);
    if (pid) return { alive: true, pid };
  }

  return { alive: false };
}

// ── Cache Management ─────────────────────────────────────────────────

/**
 * Load project map: encoded dir name → project ID.
 */
async function loadProjectMap(): Promise<Map<string, string>> {
  const projects = await query<{ id: string; path: string }>(
    `SELECT id, path FROM projects WHERE path IS NOT NULL AND path != ''`
  );

  const map = new Map<string, string>();
  for (const proj of projects) {
    const resolvedPath = proj.path.startsWith('~')
      ? path.join(os.homedir(), proj.path.slice(1))
      : proj.path;
    const encoded = resolvedPath.replace(/\//g, '-');
    map.set(encoded, proj.id);
  }
  return map;
}

/**
 * Resolve assistant handle to UUID. Accepts an optional already-acquired client
 * so callers inside a transaction can run the lookup on the same connection
 * instead of grabbing a second pool connection (which, under a held
 * transaction, contends with itself and can exhaust connectionTimeoutMillis).
 */
async function getAssistantId(handle: string, client?: PoolClient): Promise<string | null> {
  if (client) {
    const res = await client.query<{ id: string }>(
      'SELECT id FROM assistants WHERE handle = $1',
      [handle]
    );
    return res.rows[0]?.id ?? null;
  }
  const result = await querySingle<{ id: string }>(
    'SELECT id FROM assistants WHERE handle = $1',
    [handle]
  );
  return result?.id ?? null;
}

/**
 * Refresh the sessions table from scan results.
 * Updates status/pid for sessions found by the OS scanner.
 */
export async function refreshActiveSessionsCache(scanned: ActiveSession[]): Promise<void> {
  const projectMap = await loadProjectMap();
  const assistantCache = new Map<string, string>();

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const foundAssistantIds: string[] = [];
    const foundSessionIds: string[] = [];

    for (const session of scanned) {
      let assistantId = assistantCache.get(session.assistant);
      if (!assistantId) {
        // Run on the held transaction client — not the pool — so the scanner
        // does not acquire a second connection while its transaction is open.
        const id = await getAssistantId(session.assistant, client);
        if (!id) continue;
        assistantId = id;
        assistantCache.set(session.assistant, id);
      }

      let projectId: string | null = null;
      if (session.project_dir) {
        projectId = projectMap.get(session.project_dir) ?? null;
      }

      foundAssistantIds.push(assistantId);
      foundSessionIds.push(session.session_id);

      // Upsert: uses the UNIQUE(assistant_id, id) constraint.
      // pid is authoritative from the scan result — Tier 1 only emits live PIDs,
      // Tier 3 emits null (mtime-only). Direct assignment clears stale PIDs that
      // were set by a heartbeat for a process that has since died.
      await client.query(
        `INSERT INTO sessions (id, assistant_id, project_id, file_path, project_dir, pid, status, last_seen_at, first_seen_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'active', NOW(), NOW())
         ON CONFLICT (id) DO UPDATE SET
           project_id = COALESCE(EXCLUDED.project_id, sessions.project_id),
           file_path = EXCLUDED.file_path,
           project_dir = COALESCE(EXCLUDED.project_dir, sessions.project_dir),
           pid = EXCLUDED.pid,
           status = 'active',
           last_seen_at = NOW(),
           updated_at = NOW()`,
        [session.session_id, assistantId, projectId, session.file_path, session.project_dir, session.pid]
      );
    }

    // Find candidates for deactivation: currently-active sessions that the
    // scanner did not surface this tick. We do NOT trust the scanner miss
    // alone — many code paths (codex sessions without a recurring heartbeat,
    // fuser timeouts, transient PID races) can drop a session from a single
    // scan even though its process is still alive. Recheck each candidate's
    // PID with kill(0) and only deactivate on positive evidence of death.
    let candidatesResult;
    if (foundSessionIds.length > 0) {
      candidatesResult = await client.query<{ id: string; pid: number | null }>(
        `SELECT id, pid FROM sessions
         WHERE status = 'active'
           AND NOT EXISTS (
             SELECT 1
             FROM unnest($1::uuid[], $2::text[]) AS found(assistant_id, session_id)
             WHERE found.assistant_id = sessions.assistant_id
               AND found.session_id = sessions.id
           )`,
        [foundAssistantIds, foundSessionIds]
      );
    } else {
      candidatesResult = await client.query<{ id: string; pid: number | null }>(
        `SELECT id, pid FROM sessions WHERE status = 'active'`
      );
    }

    const toDeactivate: string[] = [];
    for (const row of candidatesResult.rows) {
      if (row.pid === null || !isPidAlive(row.pid)) {
        toDeactivate.push(row.id);
      }
    }

    if (toDeactivate.length > 0) {
      await client.query(
        `UPDATE sessions
         SET status = 'inactive', updated_at = NOW()
         WHERE id = ANY($1::text[])`,
        [toDeactivate]
      );
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Get cached active sessions from the DB with joined metadata.
 * Now reads directly from the unified sessions table.
 */
export async function getCachedActiveSessions(filters?: {
  assistant?: string;
  project_id?: string;
  status?: string;
}): Promise<ActiveSessionRow[]> {
  const conditions: string[] = [];
  const params: any[] = [];
  let paramIndex = 1;

  const status = filters?.status ?? 'active';
  conditions.push(`s.status = $${paramIndex++}`);
  params.push(status);

  if (filters?.assistant) {
    conditions.push(`a.handle = $${paramIndex++}`);
    params.push(filters.assistant);
  }

  if (filters?.project_id) {
    conditions.push(`s.project_id = $${paramIndex++}`);
    params.push(filters.project_id);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  return query<ActiveSessionRow>(
    `SELECT
      s.id,
      s.assistant_id,
      a.handle as assistant_handle,
      a.name as assistant_name,
      s.project_id,
      p.handle as project_handle,
      p.name as project_name,
      p.display_name as project_display_name,
      s.file_path,
      s.project_dir,
      s.pid,
      s.status,
      s.last_seen_at,
      s.first_seen_at,
      s.created_at,
      s.updated_at,
      s.name,
      s.summary,
      s.message_count,
      ${MESSAGES_SINCE_COMPACTION_SQL} AS messages_since_compaction,
      s.started_at,
      s.ended_at,
      s.model,
      s.current_model,
      s.reasoning_effort,
      s.context_window_tokens,
      s.nickname,
      ${LED_TEAMS_SQL} AS led_teams,
      s.terminal_session_id,
      s.voice_reply_version,
      s.voice_reply_seen_at,
      ss.updated_at AS summary_updated_at
    FROM sessions s
    JOIN assistants a ON a.id = s.assistant_id
    LEFT JOIN projects p ON p.id = s.project_id
    LEFT JOIN session_summaries ss ON ss.session_id = s.id
    ${whereClause}
    ORDER BY s.last_seen_at DESC`,
    params
  );
}

/**
 * Read cached active sessions and validate every non-null pid with kill -0.
 * Dead PIDs trigger an immediate row deactivation so subsequent reads (and
 * the UI's Connect gate) reflect reality without waiting for the next 10s
 * background scan.
 */
export async function getCachedActiveSessionsWithLiveness(filters?: {
  assistant?: string;
  project_id?: string;
  status?: string;
}): Promise<ActiveSessionRow[]> {
  const [rows, daemonOwned] = await Promise.all([
    getCachedActiveSessions(filters),
    listDaemonPtyPids(),
  ]);
  const stale: string[] = [];
  const live: ActiveSessionRow[] = [];
  for (const row of rows) {
    if (row.pid != null && !isPidAlive(row.pid)) {
      stale.push(row.id);
    } else {
      live.push({
        ...row,
        pid_is_self: row.pid != null && daemonOwned.has(row.pid),
      });
    }
  }
  if (stale.length > 0) {
    await query(
      `UPDATE sessions
       SET status = 'inactive', pid = NULL, updated_at = NOW()
       WHERE id = ANY($1::text[]) AND status = 'active'`,
      [stale]
    );
    log.info({ count: stale.length, sessionIds: stale }, 'deactivated sessions with dead PIDs on read');
  }
  return live;
}

/**
 * Get a single active session by its id (file UUID).
 *
 * `sessions` has a single-column primary key on `id`, so this returns at most
 * one row by construction. It previously carried a three-tier ORDER BY to pick
 * between duplicate rows for one session UUID (a phantom claude-code row beside
 * the real codex-cli row, say); the consolidation made that state a constraint
 * violation rather than a possible one, and the ordering was removed with the
 * rest of the grace-period scaffolding.
 *
 * What replaced it is the write-path guard in `heartbeatSession`: a collision on
 * the same id resolves by PID liveness, so a live incumbent refuses the
 * heartbeat and a dead-or-absent one is taken over in place.
 */
export async function getActiveSessionBySessionId(sessionId: string): Promise<ActiveSessionRow | null> {
  return querySingle<ActiveSessionRow>(
    `SELECT
      s.id,
      s.assistant_id,
      a.handle as assistant_handle,
      a.name as assistant_name,
      s.project_id,
      p.handle as project_handle,
      p.name as project_name,
      p.display_name as project_display_name,
      s.file_path,
      s.project_dir,
      s.pid,
      s.status,
      s.last_seen_at,
      s.first_seen_at,
      s.created_at,
      s.updated_at,
      s.name,
      s.summary,
      s.message_count,
      ${MESSAGES_SINCE_COMPACTION_SQL} AS messages_since_compaction,
      s.started_at,
      s.ended_at,
      s.model,
      s.current_model,
      s.reasoning_effort,
      s.context_window_tokens,
      s.nickname,
      ${LED_TEAMS_SQL} AS led_teams,
      s.terminal_session_id,
      s.voice_reply_version,
      s.voice_reply_seen_at,
      ss.updated_at AS summary_updated_at
    FROM sessions s
    JOIN assistants a ON a.id = s.assistant_id
    LEFT JOIN projects p ON p.id = s.project_id
    LEFT JOIN session_summaries ss ON ss.session_id = s.id
    WHERE s.id = $1`,
    [sessionId]
  );
}

/**
 * Look up the most-recently-seen ACTIVE session attached to a given OS PID.
 *
 * Used by the MCP server's current-session resolver after KHEF_SESSION_ID and
 * before the weaker iTerm2 terminal-session fallback. The MCP server walks its
 * own ancestor PIDs (process.ppid, ppid of ppid, ...) and asks the API to match
 * each one against this table.
 *
 * status='active' filters out stale rows where the PID has been reused since
 * the session ended. We also pick the most recent active row in the rare case
 * a PID is double-claimed before deactivation.
 */
export async function getActiveSessionByPid(pid: number): Promise<ActiveSessionRow | null> {
  return querySingle<ActiveSessionRow>(
    `SELECT
      s.id,
      s.assistant_id,
      a.handle as assistant_handle,
      a.name as assistant_name,
      s.project_id,
      p.handle as project_handle,
      p.name as project_name,
      p.display_name as project_display_name,
      s.file_path,
      s.project_dir,
      s.pid,
      s.status,
      s.last_seen_at,
      s.first_seen_at,
      s.created_at,
      s.updated_at,
      s.name,
      s.summary,
      s.message_count,
      ${MESSAGES_SINCE_COMPACTION_SQL} AS messages_since_compaction,
      s.started_at,
      s.ended_at,
      s.model,
      s.current_model,
      s.reasoning_effort,
      s.context_window_tokens,
      s.nickname,
      ${LED_TEAMS_SQL} AS led_teams,
      s.terminal_session_id,
      s.voice_reply_version,
      s.voice_reply_seen_at,
      ss.updated_at AS summary_updated_at
    FROM sessions s
    JOIN assistants a ON a.id = s.assistant_id
    LEFT JOIN projects p ON p.id = s.project_id
    LEFT JOIN session_summaries ss ON ss.session_id = s.id
    WHERE s.pid = $1 AND s.status = 'active'
    ORDER BY s.last_seen_at DESC
    LIMIT 1`,
    [pid]
  );
}

export interface HeartbeatOptions {
  pid?: number;
  terminalSessionId?: string;
  /** Defaults to 'claude-code' for backward compatibility with the UserPromptSubmit hook. */
  assistantHandle?: string;
  /**
   * Absolute working directory of the session. Used by Codex (which stores
   * transcripts under ~/.codex/sessions/YYYY/MM/DD/) to derive project_dir
   * from session_meta.payload.cwd. Ignored by Claude callers, which keep
   * deriving project_dir from the ~/.claude/projects/ file path.
   */
  projectPath?: string;
  /**
   * Voice-reply contract version, sent ONLY by a Khef voice hook that actually
   * ran. Its presence is the capability: a provider name cannot tell us whether
   * a hook is installed, trusted, and executing, but a hook reporting this
   * proves all three at once.
   *
   * Omitted by every other heartbeat caller, which leaves any previously
   * reported capability alone rather than clearing it — an ordinary heartbeat
   * says nothing about the voice hooks either way. Expiry is by timestamp, not
   * by absence from one heartbeat.
   */
  voiceReplyVersion?: number;
}

function normalizeTerminalSessionId(value?: string | null): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  return trimmed.includes(':') ? trimmed.split(':').pop() || null : trimmed;
}

/**
 * Register or refresh an active session via heartbeat.
 *
 * Claude Code: called by the UserPromptSubmit hook with $PPID; project_dir
 *   is extracted from the ~/.claude/projects/<encoded-dir>/ file path.
 * Codex CLI: called via the Codex registration helper with assistantHandle
 *   'codex-cli' and projectPath from session_meta.payload.cwd.
 *
 * When a PID is provided, any other active session with that same PID
 * is marked inactive (handles /clear session transitions in the same terminal).
 */
export async function heartbeatSession(
  sessionId: string,
  filePath: string,
  opts: HeartbeatOptions = {}
): Promise<void> {
  const { pid, terminalSessionId, assistantHandle, projectPath, voiceReplyVersion } = opts;

  // Reject a heartbeat whose supplied PID is already dead. An orphaned wrapper
  // (e.g. a stale codeks process) can keep posting heartbeats for a session
  // UUID with its own PID/terminal_session_id; if that PID is gone we must not
  // let it clobber the live row's pid/terminal_session_id and steal live-message
  // delivery. We still record presence (last_seen_at) but drop the dead PID and
  // its terminal so the upsert below cannot overwrite a healthy target.
  let effectivePid: number | undefined = pid;
  let effectiveTerminalSessionId: string | null | undefined = terminalSessionId;
  // PID actually persisted on the row (incoming PID on takeover, else the
  // incumbent's). Used only for the closing log line so it reflects reality.
  let heartbeatLandedPid: number | null = null;
  if (pid != null && !isPidAlive(pid)) {
    log.warn({ sessionId, pid }, 'Ignoring heartbeat PID — process is already dead');
    effectivePid = undefined;
    effectiveTerminalSessionId = undefined;
  }

  // Infer the assistant from the transcript path when the caller did not
  // pass one explicitly. Codex transcripts live under ~/.codex/sessions and
  // Claude Code transcripts under ~/.claude/projects; without this inference
  // every codex heartbeat (which posts to the generic /heartbeat endpoint
  // with no assistant in the body) would register a phantom claude-code row
  // owning the codex session UUID, leading to duplicate rows in the active
  // list and crashes in clients that key by sessionID alone.
  const codexSessionsRoot = path.join(os.homedir(), '.codex', 'sessions');
  const resolvedAssistantHandle = assistantHandle
    ?? (filePath.startsWith(codexSessionsRoot + path.sep) ? 'codex-cli' : 'claude-code');
  const normalizedTerminalSessionId = normalizeTerminalSessionId(effectiveTerminalSessionId);

  // Derive project_dir. Claude: from the ~/.claude/projects/<encoded>/ path.
  // Codex: encode the cwd the same way (slash → dash) so project_dir means
  // the same thing across assistants and matches loadProjectMap() keys.
  let projectDir: string | null = null;
  if (projectPath) {
    const resolved = projectPath.startsWith('~')
      ? path.join(os.homedir(), projectPath.slice(1))
      : projectPath;
    projectDir = resolved.replace(/\//g, '-');
  } else {
    const projectsPrefix = PROJECTS_DIR + '/';
    if (filePath.startsWith(projectsPrefix)) {
      const relative = filePath.slice(projectsPrefix.length);
      const slashIdx = relative.indexOf('/');
      if (slashIdx > 0) {
        projectDir = relative.slice(0, slashIdx);
      }
    }
  }

  // Resolve project_id from project_dir
  let projectId: string | null = null;
  if (projectDir) {
    const projectMap = await loadProjectMap();
    projectId = projectMap.get(projectDir) ?? null;
  }

  const assistantId = await getAssistantId(resolvedAssistantHandle);
  if (!assistantId) {
    log.warn({ assistantHandle: resolvedAssistantHandle }, 'Cannot heartbeat: assistant not found');
    return;
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // If a live PID is provided, clear it from any other active session
    // (handles /clear — same terminal, new session ID)
    if (effectivePid) {
      await client.query(
        `UPDATE sessions
         SET pid = NULL, status = 'inactive', updated_at = NOW()
         WHERE pid = $1 AND id != $2 AND status = 'active'`,
        [effectivePid, sessionId]
      );
    }

    // Guard against two wrappers heartbeating the same session UUID from
    // different terminals. The rightful owner of pid/terminal_session_id is
    // whoever currently has a LIVE pid on the row. When a second wrapper
    // heartbeats with a different (also-live) pid, it must NOT overwrite the
    // established owner's terminal_session_id — otherwise live-message delivery
    // would target the wrong iTerm pane. We still refresh last_seen_at so the
    // session stays active, but the pid/terminal fields belong to the incumbent.
    // Scoped to the session UUID alone, not (assistant, UUID). The UUID is the
    // primary key now, so at most one row can exist for it — and a heartbeat
    // arriving under a DIFFERENT assistant for the same UUID (the old "phantom
    // row" case) has to be seen here. Scoping this by assistant would find no
    // incumbent, take over, and then fail the INSERT on the primary key,
    // 500ing the hook on the identity-critical path.
    const existing = await client.query<{ pid: number | null; terminal_session_id: string | null; assistant_id: string }>(
      `SELECT pid, terminal_session_id, assistant_id FROM sessions
       WHERE id = $1`,
      [sessionId]
    );
    const existingRow = existing.rows[0];

    // Cross-assistant collision: a heartbeat arrived for a session UUID that already
    // belongs to a DIFFERENT assistant. Before consolidation both rows could coexist
    // (UNIQUE was on (assistant_id, id)) and getActiveSessionBySessionId had to
    // disambiguate them at read time — the "phantom row" case, which caused live-message
    // misrouting. The UUID is the primary key now, so the state is unreachable and an
    // unguarded heartbeat here would violate the PK and 500 the hook on every prompt.
    //
    // LIVENESS decides, mirroring the same-assistant takeover guard below: a live row is
    // never displaced, a dead one yields to a live writer. Arrival order must NOT decide —
    // the known producer of these collisions is the assistant fallback at the top of this
    // function defaulting to 'claude-code', so the mis-registration frequently arrives
    // FIRST, and refusing on arrival order would lock the real session out of its own row
    // and kill its live-message delivery.
    //
    // A collision here can only be two writers describing the SAME underlying session (the
    // migration's pre-flight assertion guarantees no legacy duplicates), so correcting
    // assistant_id in place is fixing the record, not stealing a row — and updating in
    // place preserves the nickname and every other identity field keyed by this UUID.
    if (existingRow && existingRow.assistant_id !== assistantId) {
      const incumbentLive = existingRow.pid != null && isPidAlive(existingRow.pid);
      const incomingLive = effectivePid != null && isPidAlive(effectivePid);

      if (incumbentLive || !incomingLive) {
        // Branch 1 (live incumbent) and branch 3 (neither live): keep the incumbent.
        // With no liveness evidence favouring the incomer, do not guess.
        log.warn(
          {
            sessionId,
            incumbentAssistantId: existingRow.assistant_id,
            incomingAssistantId: assistantId,
            incumbentLive,
            incomingLive,
          },
          'Refusing heartbeat — session UUID already registered to a different assistant',
        );
        await client.query('COMMIT');
        return;
      }

      // Branch 2: incumbent is dead/absent and the incomer is live — correct the record.
      // Everything else on the row (nickname, identity links, counters) is untouched.
      log.warn(
        {
          sessionId,
          incumbentAssistantId: existingRow.assistant_id,
          incomingAssistantId: assistantId,
          incomingPid: effectivePid,
        },
        'Cross-assistant takeover — correcting mis-registration',
      );
      await client.query(
        `UPDATE sessions
            SET assistant_id = $2,
                pid = $3,
                terminal_session_id = $4,
                file_path = $5,
                status = 'active',
                last_seen_at = NOW(),
                updated_at = NOW()
          WHERE id = $1`,
        [sessionId, assistantId, effectivePid ?? null, normalizedTerminalSessionId ?? null, filePath]
      );
      await client.query('COMMIT');
      return;
    }

    const incumbentHasLivePid =
      existingRow?.pid != null &&
      existingRow.pid !== effectivePid &&
      isPidAlive(existingRow.pid);

    // Take over pid/terminal whenever there is no live incumbent owning the
    // row. This includes terminal-only heartbeats (pid optional in the public
    // contract): a heartbeat carrying just terminal_session_id must still be
    // able to record it when no other live PID owns the session. If a different
    // live pid already owns the row, keep the incumbent's values.
    const takeOver = !incumbentHasLivePid;
    if (incumbentHasLivePid) {
      log.warn(
        { sessionId, incomingPid: effectivePid, incumbentPid: existingRow?.pid },
        'Refusing heartbeat takeover — session UUID already owned by a different live PID',
      );
    }

    const upsertPid = takeOver ? effectivePid : null;
    const upsertTerminal = takeOver ? normalizedTerminalSessionId : null;
    // pid is COALESCE(EXCLUDED.pid, sessions.pid): incoming pid wins, else the
    // incumbent's is preserved. Mirror that for the closing log line.
    heartbeatLandedPid = (upsertPid ?? existingRow?.pid) ?? null;

    // Upsert this session using the UNIQUE(assistant_id, session_id) constraint.
    //   pid: COALESCE so a non-takeover heartbeat (null bind) preserves the
    //     incumbent's pid instead of clobbering it.
    //   terminal_session_id: on takeover ($8 = true) the incoming value is
    //     authoritative even when null (the rightful owner may have no iTerm
    //     terminal); on a non-takeover heartbeat ($8 = false) the incumbent's
    //     terminal is preserved.
    await client.query(
      `INSERT INTO sessions (id, assistant_id, project_id, file_path, project_dir, pid, terminal_session_id, status, last_seen_at, first_seen_at, voice_reply_version, voice_reply_seen_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'active', NOW(), NOW(), $9, CASE WHEN $9::int IS NULL THEN NULL ELSE NOW() END)
       ON CONFLICT (id) DO UPDATE SET
         project_id = COALESCE(EXCLUDED.project_id, sessions.project_id),
         file_path = EXCLUDED.file_path,
         project_dir = COALESCE(EXCLUDED.project_dir, sessions.project_dir),
         pid = COALESCE(EXCLUDED.pid, sessions.pid),
         terminal_session_id = CASE WHEN $8 THEN EXCLUDED.terminal_session_id ELSE sessions.terminal_session_id END,
         status = 'active',
         last_seen_at = NOW(),
         -- COALESCE, not assignment: a heartbeat WITHOUT a version (every
         -- non-voice caller) must leave an existing capability alone rather
         -- than clear it. Only a reporting hook moves these, and only forward.
         -- Expiry is judged by voice_reply_seen_at at read time, so a stale
         -- capability lapses on its own without any heartbeat having to erase it.
         voice_reply_version = COALESCE(EXCLUDED.voice_reply_version, sessions.voice_reply_version),
         voice_reply_seen_at = CASE
           WHEN EXCLUDED.voice_reply_version IS NOT NULL THEN NOW()
           ELSE sessions.voice_reply_seen_at
         END,
         updated_at = NOW()`,
      [sessionId, assistantId, projectId, filePath, projectDir, upsertPid ?? null, upsertTerminal, takeOver, voiceReplyVersion ?? null]
    );

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  log.info(
    { sessionId, assistantHandle: resolvedAssistantHandle, projectDir, pid: heartbeatLandedPid ?? null },
    'Session heartbeat registered',
  );
}

/**
 * Assign a nickname to a session.
 * Called by the SessionStart hook to give each session a human-friendly name.
 *
 * If `requestedNickname` is provided, the session claims that name (allows
 * sharing — multiple sessions can hold the same nickname, e.g. for broadcast).
 * If not provided and the session already has a nickname, returns it.
 *
 * Claude Code agent-view sessions (the `claude agents` grid / background agents)
 * are NOT auto-nicknamed: every switch/dispatch in that grid spawns a fresh
 * session_id carrying the same `agent-name` marker, so auto-generating a
 * nickname for each produces a churn of throwaway names (torie → gerda → sue →
 * …) for what the user experiences as one task. Those sessions surface under
 * their agent-name / task label instead. An explicit `requestedNickname` still
 * claims a name (so a user can name one deliberately).
 *
 * Otherwise auto-generates a unique one.
 */
export async function assignNickname(sessionId: string, requestedNickname?: string): Promise<string | null> {
  const existing = await querySingle<{ nickname: string | null; file_path: string | null }>(
    'SELECT nickname, file_path FROM sessions WHERE id = $1',
    [sessionId]
  );

  if (!existing) return null; // session not registered yet

  // Explicit claim — always update, even if session already has a different nickname
  // Multiple sessions can share a nickname (for cross-session broadcast) — no displacement
  if (requestedNickname) {
    const normalized = requestedNickname.toLowerCase().trim();

    await query(
      `UPDATE sessions SET nickname = $1, updated_at = NOW() WHERE id = $2`,
      [normalized, sessionId]
    );
    log.info({ sessionId, nickname: normalized, explicit: true }, 'Nickname claimed');
    return normalized;
  }

  if (existing.nickname) return existing.nickname;

  // Skip auto-nicknaming Claude Code agent-view / background-agent sessions.
  // Detected by the `agent-name` marker near the top of the transcript.
  if (existing.file_path) {
    const agentName = await readClaudeAgentName(existing.file_path);
    if (agentName) {
      log.info({ sessionId, agentName }, 'Skipping auto-nickname for agent-view session');
      return null;
    }
  }

  const nickname = await generateNickname();
  await query(
    `UPDATE sessions SET nickname = $1, updated_at = NOW() WHERE id = $2 AND nickname IS NULL`,
    [nickname, sessionId]
  );

  log.info({ sessionId, nickname }, 'Nickname assigned');
  return nickname;
}

// ── Codex Session Registration ───────────────────────────────────────

export interface CodexRegistrationResult {
  session_id: string;
  nickname: string | null;
  file_path: string;
  project_id: string | null;
  project_handle: string | null;
  cwd: string | null;
  synced: boolean;
}

/**
 * Register a Codex session as active using its real session UUID from
 * session_meta.payload.id. Reads metadata from the JSONL, optionally syncs
 * the transcript so the same row holds both runtime state and parsed
 * messages, then heartbeats with assistantHandle 'codex-cli' and assigns
 * (or fetches) a nickname.
 *
 * The Codex CLI process does not call this itself — it is invoked by the
 * Codex wrapper (lib/shell/codeks.sh) once it discovers the new JSONL on
 * disk, or directly via POST /api/active-sessions/register-codex.
 */
export async function registerCodexSessionFile(
  filePath: string,
  opts: {
    /** Reject the file when its embedded UUID differs from the calling Codex hook. */
    expectedSessionId?: string;
    pid?: number;
    terminalSessionId?: string;
    /** Skip nickname assignment (default: assign). */
    assignNickname?: boolean;
    /** Skip syncing transcript content (default: sync). */
    syncTranscript?: boolean;
  } = {}
): Promise<CodexRegistrationResult> {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Codex session file does not exist: ${filePath}`);
  }

  const meta: CodexSessionMeta | null = await readCodexSessionMeta(filePath);
  if (!meta) {
    throw new Error(`No session_meta found in Codex JSONL: ${filePath}`);
  }
  if (opts.expectedSessionId && meta.sessionId !== opts.expectedSessionId) {
    throw new Error(
      `Codex session mismatch: hook reported ${opts.expectedSessionId}, ` +
      `but ${filePath} contains ${meta.sessionId}`
    );
  }

  // Sync transcript content first so chunks/messages land before the UI shows
  // the session as active. Failure here should not block heartbeat.
  if (opts.syncTranscript !== false) {
    try {
      const projectMap = await loadSessionProjectMap();
      await syncOneSessionFile(filePath, projectMap);
    } catch (err) {
      log.warn({ err, filePath }, 'Codex transcript sync failed during registration');
    }
  }

  await heartbeatSession(meta.sessionId, filePath, {
    pid: opts.pid,
    terminalSessionId: opts.terminalSessionId,
    assistantHandle: 'codex-cli',
    projectPath: meta.cwd ?? undefined,
  });

  let nickname: string | null = null;
  if (opts.assignNickname !== false) {
    nickname = await assignNickname(meta.sessionId);
  } else {
    const row = await querySingle<{ nickname: string | null }>(
      'SELECT nickname FROM sessions WHERE id = $1',
      [meta.sessionId]
    );
    nickname = row?.nickname ?? null;
  }

  // Look up project handle for the response (project_id was resolved during heartbeat).
  const projectRow = await querySingle<{ project_id: string | null; project_handle: string | null }>(
    `SELECT s.project_id, p.handle as project_handle
     FROM sessions s LEFT JOIN projects p ON p.id = s.project_id
     WHERE s.id = $1`,
    [meta.sessionId]
  );

  return {
    session_id: meta.sessionId,
    nickname,
    file_path: filePath,
    project_id: projectRow?.project_id ?? null,
    project_handle: projectRow?.project_handle ?? null,
    cwd: meta.cwd,
    synced: opts.syncTranscript !== false,
  };
}

/**
 * Resolve a session identifier (UUID or nickname) to all matching active session_ids.
 * Returns multiple results when a nickname is shared across sessions (cross-session broadcast).
 * Results are ordered by last_seen_at DESC (most recent first).
 */
export async function resolveSessionIds(identifier: string): Promise<string[]> {
  // If it looks like a full UUID, return as-is
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(identifier)) {
    return [identifier];
  }

  // If it looks like a partial UUID (hex with optional dashes, 8+ chars), try prefix match
  if (/^[0-9a-f-]{8,}$/i.test(identifier)) {
    const rows = await query<{ id: string }>(
      `SELECT id FROM sessions WHERE id LIKE $1 AND status = 'active' ORDER BY last_seen_at DESC LIMIT 2`,
      [identifier.toLowerCase() + '%']
    );
    if (rows.length === 1) return [rows[0].id];
    // 0 matches or ambiguous (2+) — fall through
  }

  const identityScope = await maybeGetSessionIdentityScopeByName(identifier);
  if (identityScope) {
    const currentHolder = identityScope.members.find((member) => member.is_current);
    return currentHolder?.status === 'active' ? [currentHolder.session_id] : [];
  }

  // Nickname lookup — may return multiple active sessions sharing the same name.
  // Filter out stale active sessions: if the most recent session with this nickname
  // is inactive, any older "active" sessions are stale (never properly deactivated).
  const rows = await query<{ id: string; status: string }>(
    `SELECT id, status FROM sessions WHERE nickname = $1 ORDER BY last_seen_at DESC`,
    [identifier.toLowerCase()]
  );

  if (rows.length === 0) return [];

  // If the most recent session is inactive, don't fall back to older stale "active" ones
  if (rows[0].status === 'inactive') return [];

  return rows.filter(r => r.status === 'active').map(r => r.id);
}

/**
 * Check if a nickname has an inactive session (for better error messages).
 * Returns the session_id if found, null otherwise.
 */
export async function findInactiveSession(nickname: string): Promise<string | null> {
  const identityScope = await maybeGetSessionIdentityScopeByName(nickname);
  if (identityScope) {
    const currentHolder = identityScope.members.find((member) => member.is_current);
    if (currentHolder && currentHolder.status !== 'active') return currentHolder.session_id;
    return null;
  }

  const row = await querySingle<{ id: string }>(
    `SELECT id FROM sessions WHERE nickname = $1 AND status = 'inactive' ORDER BY last_seen_at DESC LIMIT 1`,
    [nickname.toLowerCase()]
  );
  return row?.id ?? null;
}

async function maybeGetSessionIdentityScopeByName(name: string) {
  try {
    return await getSessionIdentityScopeByName(name);
  } catch (err) {
    if (err instanceof SessionIdentityValidationError) return null;
    throw err;
  }
}

/**
 * Resolve a session identifier (UUID or nickname) to a single id.
 * When a nickname matches multiple active sessions, returns the most recently seen.
 */
export async function resolveSessionId(identifier: string): Promise<string | null> {
  const ids = await resolveSessionIds(identifier);
  return ids[0] ?? null;
}

// ── Session Termination ──────────────────────────────────────────────

/**
 * Terminate an active session by sending SIGTERM to its PID.
 * Returns the PID that was signaled, or null if no live PID was found.
 */
export async function terminateSession(sessionId: string): Promise<{ terminated: boolean; pid: number | null }> {
  const row = await querySingle<{ pid: number | null }>(
    `SELECT pid FROM sessions WHERE id = $1 AND status = 'active'`,
    [sessionId]
  );

  if (!row?.pid) {
    return { terminated: false, pid: null };
  }

  if (!isPidAlive(row.pid)) {
    // PID is already dead — mark inactive
    await deactivateSession(sessionId);
    return { terminated: false, pid: row.pid };
  }

  try {
    process.kill(row.pid, 'SIGTERM');
    log.info({ sessionId, pid: row.pid }, 'Sent SIGTERM to session');

    await deactivateSession(sessionId);

    return { terminated: true, pid: row.pid };
  } catch (err) {
    log.warn({ sessionId, pid: row.pid, err }, 'Failed to send SIGTERM');
    return { terminated: false, pid: row.pid };
  }
}

// ── Session Deactivation ─────────────────────────────────────────────

/**
 * Mark a session as inactive. Called by the SessionEnd hook and by
 * terminateSession when the PID is dead or after sending SIGTERM.
 */
export async function deactivateSession(sessionId: string): Promise<boolean> {
  const result = await query(
    `UPDATE sessions SET status = 'inactive', updated_at = NOW() WHERE id = $1 AND status = 'active'`,
    [sessionId]
  );
  return (result as any).rowCount > 0;
}

// ── Background Scanner ───────────────────────────────────────────────

/**
 * Run a single scan cycle: detect active sessions and refresh the cache.
 */
export async function runScanCycle(work: () => Promise<void> = async () => {
  const scanned = await scanActiveSessions();
  await refreshActiveSessionsCache(scanned);
  log.debug({ count: scanned.length }, 'Background scan complete');
}): Promise<void> {
  if (scanCycleInFlight) return;
  scanCycleInFlight = true;
  try {
    await work();
  } catch (err) {
    log.warn({ err }, 'Background scan failed');
  } finally {
    scanCycleInFlight = false;
  }
}

/**
 * Start the background scanner. Runs immediately, then every SCAN_INTERVAL_MS.
 */
export function startBackgroundScanner(): void {
  if (scannerInterval) return;

  log.info({ intervalMs: SCAN_INTERVAL_MS }, 'Active session scanner started');
  runScanCycle(); // Run immediately on startup
  scannerInterval = setInterval(runScanCycle, SCAN_INTERVAL_MS);
}

/**
 * Stop the background scanner.
 */
export function stopBackgroundScanner(): void {
  if (scannerInterval) {
    clearInterval(scannerInterval);
    scannerInterval = null;
    log.info('Active session scanner stopped');
  }
}

// ── Response Formatting ──────────────────────────────────────────────

/**
 * Format an active session row for API response.
 */
export function formatActiveSession(row: ActiveSessionRow) {
  return {
    id: row.id,
    nickname: row.nickname,
    led_teams: row.led_teams,
    assistant: {
      id: row.assistant_id,
      handle: row.assistant_handle,
      name: row.assistant_name,
    },
    project: row.project_id ? {
      id: row.project_id,
      handle: row.project_handle,
      name: row.project_name,
      display_name: row.project_display_name,
    } : null,
    file_path: row.file_path,
    project_dir: row.project_dir,
    pid: row.pid,
    pid_is_self: row.pid_is_self ?? false,
    terminal_session_id: row.terminal_session_id,
    // Absent (null) unless a hook reported recently. The Voice client reads
    // ONLY this to decide whether a target can speak a reply back — never the
    // assistant handle, which cannot know whether a hook is installed and
    // trusted on this particular machine.
    capabilities: {
      voice_reply: voiceReplyCapability(row.voice_reply_version, row.voice_reply_seen_at),
    },
    status: row.status,
    last_seen_at: row.last_seen_at?.toISOString() ?? null,
    first_seen_at: row.first_seen_at?.toISOString() ?? null,
    created_at: row.created_at?.toISOString() ?? null,
    updated_at: row.updated_at?.toISOString() ?? null,
    summary_updated_at: row.summary_updated_at?.toISOString() ?? null,
    transcript: row.message_count != null ? {
      synced_session_id: row.id,
      name: row.name,
      summary: row.summary,
      message_count: row.message_count,
      messages_since_compaction: row.messages_since_compaction,
      started_at: row.started_at?.toISOString() ?? null,
      ended_at: row.ended_at?.toISOString() ?? null,
      model: row.model ?? null,
      current_model: row.current_model ?? null,
      reasoning_effort: row.reasoning_effort ?? null,
      context_window_tokens: row.context_window_tokens ? parseInt(row.context_window_tokens, 10) : null,
    } : null,
  };
}
