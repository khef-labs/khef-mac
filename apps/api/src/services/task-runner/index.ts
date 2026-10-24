/**
 * Task runner background worker.
 *
 * Runs a single in-process loop on a fixed interval (default 30s). Each tick:
 *   1. sweepStuckClaims — mark long-stuck 'claimed' ledger rows as 'abandoned'
 *   2. processSchedules — fire due schedules, advance next_run_at
 *
 * Triggers come in Phase B. The loop guards against overlap so a slow tick
 * never collides with the next interval.
 */

import { logger } from '../../lib/logger';
import { query } from '../../db/client';
import { sweepStuckClaims } from './sweep';
import { processSchedules, ProcessSchedulesResult } from './schedules';
import { processTriggers, ProcessTriggersResult } from './triggers';
import { cleanupJobHistory, CLEANUP_INTERVAL_MS } from './retention';

const log = logger.child({ component: 'task-runner' });

const DEFAULT_INTERVAL_MS = 30_000;

interface RunnerState {
  intervalMs: number;
  timer: ReturnType<typeof setInterval> | null;
  ticking: boolean;
  lastTickStartedAt: Date | null;
  lastTickFinishedAt: Date | null;
  lastTickError: string | null;
  lastTickResult: ProcessSchedulesResult | null;
  lastTickTriggerResult: ProcessTriggersResult | null;
  stopping: boolean;
  lastCleanupAt: number;
}

let state: RunnerState | null = null;

export interface TaskRunnerHandle {
  stop(): Promise<void>;
}

export interface TaskRunnerStatus {
  enabled: boolean;
  intervalMs: number;
  lastTickStartedAt: string | null;
  lastTickFinishedAt: string | null;
  lastTickError: string | null;
  lastTickResult: ProcessSchedulesResult | null;
  lastTickTriggerResult: ProcessTriggersResult | null;
  nextTickEta: string | null;
  stuckClaimCount: number;
}

export function startTaskRunner(opts?: { intervalMs?: number }): TaskRunnerHandle {
  if (state) {
    log.warn('Task runner already running — ignoring duplicate start');
    return makeHandle();
  }
  const intervalMs = opts?.intervalMs ?? (parseInt(process.env.TASK_RUNNER_INTERVAL_MS ?? '', 10) || DEFAULT_INTERVAL_MS);
  state = {
    intervalMs,
    timer: null,
    ticking: false,
    lastTickStartedAt: null,
    lastTickFinishedAt: null,
    lastTickError: null,
    lastTickResult: null,
    lastTickTriggerResult: null,
    stopping: false,
    lastCleanupAt: 0,
  };
  state.timer = setInterval(tick, intervalMs);
  log.info({ intervalMs }, 'Task runner started');
  // Fire-and-forget a first tick immediately so newly-due schedules do not
  // have to wait a full interval after startup.
  tick();
  return makeHandle();
}

function makeHandle(): TaskRunnerHandle {
  return {
    async stop() {
      if (!state) return;
      state.stopping = true;
      if (state.timer) clearInterval(state.timer);
      // Wait for any in-flight tick to finish.
      while (state.ticking) {
        await new Promise(r => setTimeout(r, 50));
      }
      log.info('Task runner stopped');
      state = null;
    },
  };
}

async function tick(): Promise<void> {
  if (!state) return;
  if (state.ticking) {
    log.debug('Task runner tick skipped — previous tick still running');
    return;
  }
  if (state.stopping) return;

  state.ticking = true;
  state.lastTickStartedAt = new Date();
  state.lastTickError = null;
  try {
    await sweepStuckClaims(state.intervalMs);
    state.lastTickResult = await processSchedules();
    state.lastTickTriggerResult = await processTriggers();
    if (Date.now() - state.lastCleanupAt >= CLEANUP_INTERVAL_MS) {
      state.lastCleanupAt = Date.now();
      try {
        const removed = await cleanupJobHistory();
        log.info(removed, 'Expired Kdag job history cleaned up');
      } catch (err) {
        log.error({ err }, 'Kdag history cleanup failed; will retry next hour');
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    state.lastTickError = message;
    log.error({ err: message }, 'Task runner tick failed');
  } finally {
    state.lastTickFinishedAt = new Date();
    state.ticking = false;
  }
}

export async function getTaskRunnerStatus(): Promise<TaskRunnerStatus> {
  const enabled = state !== null;
  const intervalMs = state?.intervalMs ?? DEFAULT_INTERVAL_MS;

  let nextTickEta: string | null = null;
  if (state?.lastTickFinishedAt) {
    nextTickEta = new Date(state.lastTickFinishedAt.getTime() + intervalMs).toISOString();
  }

  const thresholdSecs = Math.max(1, Math.floor((intervalMs * 3) / 1000));
  const stuck = await query<{ count: string }>(
    `SELECT (
       (SELECT COUNT(*) FROM kdag.schedule_fires WHERE status = 'claimed' AND claimed_at < NOW() - make_interval(secs => $1))
       +
       (SELECT COUNT(*) FROM kdag.trigger_fires  WHERE status = 'claimed' AND claimed_at < NOW() - make_interval(secs => $1))
     )::text AS count`,
    [thresholdSecs]
  );

  return {
    enabled,
    intervalMs,
    lastTickStartedAt: state?.lastTickStartedAt?.toISOString() ?? null,
    lastTickFinishedAt: state?.lastTickFinishedAt?.toISOString() ?? null,
    lastTickError: state?.lastTickError ?? null,
    lastTickResult: state?.lastTickResult ?? null,
    lastTickTriggerResult: state?.lastTickTriggerResult ?? null,
    nextTickEta,
    stuckClaimCount: parseInt(stuck[0]?.count ?? '0', 10) || 0,
  };
}
