import { Pool, PoolClient } from 'pg';
import { logger } from '../lib/logger';

const log = logger.child({ component: 'db' });

// Lazy pool initialization. The pool is created on first use, not at import time.
// This ensures process.env.DATABASE_URL has been set correctly by test setup
// before the pool connects (ES import hoisting runs imports before top-level code).
let pool: Pool | null = null;

function getPool(): Pool {
  if (!pool) {
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      max: 20,
      // Keep a floor of warm connections so a burst after an idle stretch does
      // not have to cold-establish many connections at once. Without a min,
      // idleTimeoutMillis drains the pool to 0; on hosts with slow localhost TCP
      // setup (e.g. Docker Desktop gvisor networking, 80-450ms/connect) a burst
      // then races connectionTimeoutMillis and surfaces as pg-pool acquisition
      // timeouts. Several background loops (active-sessions scan ~10s, task-runner
      // tick ~30s, vector-sync ~30s) fire on harmonic timers and overlap, so the
      // floor is sized to cover that combined demand plus user/MCP headroom.
      // idleTimeoutMillis will not reap below min, so these stay warm.
      min: 8,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 15000,
      keepAlive: true,
    });

    pool.on('error', (err) => {
      log.error({ err }, 'Unexpected error on idle client');
    });
  }
  return pool;
}

// pg-pool throws these exact messages when it cannot hand out a connection
// within connectionTimeoutMillis. Both happen BEFORE any query is sent to the
// server, so retrying is safe — no statement could have partially executed.
const ACQUIRE_TIMEOUT_MESSAGES = [
  'timeout exceeded when trying to connect',
  'Connection terminated due to connection timeout',
];

function isAcquireTimeout(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return ACQUIRE_TIMEOUT_MESSAGES.some((m) => msg.includes(m));
}

const ACQUIRE_RETRIES = 3;
const ACQUIRE_RETRY_BASE_MS = 250;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Run a pool operation, retrying ONLY on connection-acquisition timeouts. Under
 * a connection storm (many background loops + user requests racing slow cold
 * connects) the first acquire can time out while a warm connection frees up
 * moments later; without this a transient acquire failure surfaces to the caller
 * as a 500. The retry is scoped to pre-query acquisition errors so it can never
 * re-run a statement that already reached the server.
 */
async function withAcquireRetry<T>(op: () => Promise<T>, label: string): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= ACQUIRE_RETRIES; attempt++) {
    try {
      return await op();
    } catch (err) {
      if (!isAcquireTimeout(err) || attempt === ACQUIRE_RETRIES) throw err;
      lastErr = err;
      const delay = ACQUIRE_RETRY_BASE_MS * Math.pow(2, attempt);
      log.warn({ label, attempt: attempt + 1, delay }, 'db connection acquire timed out; retrying');
      await sleep(delay);
    }
  }
  throw lastErr;
}

// Safeguard: block destructive DDL (TRUNCATE, DROP) on non-test databases.
const DESTRUCTIVE_RE = /^\s*(TRUNCATE|DROP)\b/i;
const isTestDb = () => {
  const url = process.env.DATABASE_URL || '';
  return url.includes('_test') || url.includes(':5433') || url.includes(':5435');
};

export const query = async <T = any>(text: string, params?: any[]): Promise<T[]> => {
  if (DESTRUCTIVE_RE.test(text) && !isTestDb()) {
    throw new Error(
      `BLOCKED: destructive query on non-test database. ` +
      `DATABASE_URL: ${process.env.DATABASE_URL?.replace(/\/\/.*@/, '//*****@') || 'unknown'}. ` +
      `Set DATABASE_URL to a test database before importing db/client.`
    );
  }
  const result = await withAcquireRetry(() => getPool().query(text, params), 'query');
  return result.rows;
};

export const querySingle = async <T = any>(text: string, params?: any[]): Promise<T | null> => {
  const result = await withAcquireRetry(() => getPool().query(text, params), 'querySingle');
  return result.rows.length > 0 ? result.rows[0] : null;
};

export const getClient = (): Promise<PoolClient> => {
  return withAcquireRetry(() => getPool().connect(), 'getClient');
};

export const closePool = async (): Promise<void> => {
  if (pool) {
    await pool.end();
    pool = null;
  }
};

// The default export is the shared pool, accessed lazily. `query` and `connect`
// are wrapped in the same acquisition-timeout retry as the named helpers, so the
// many direct `pool.query(...)` / `pool.connect()` call sites (active-sessions,
// vector-sync, unified-search, session-sync, dbx builtin, ...) get the same
// protection without each having to opt in. All other pool members pass through.
export default new Proxy({} as Pool, {
  get(_target, prop) {
    const target = getPool() as any;
    if (prop === 'query') {
      return (...args: any[]) => withAcquireRetry(() => target.query(...args), 'pool.query');
    }
    if (prop === 'connect') {
      return (...args: any[]) => withAcquireRetry(() => target.connect(...args), 'pool.connect');
    }
    const value = target[prop];
    return typeof value === 'function' ? value.bind(target) : value;
  }
});
