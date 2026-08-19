/**
 * Background sync worker for vector embeddings.
 * Uses kvec (pgvector) for storage — no external vector provider needed.
 *
 * Two-phase sync:
 *   1. Embed + store: chunk content, generate embeddings, upsert into kvec
 *   2. Delete: process vector_delete_queue entries
 */

import * as os from 'os';
import { workerLogger } from '../lib/logger';
import pool from '../db/client';
import { getMemoriesCollection } from './kvec-service';
import { isTransientEmbedError } from '@khef/kvec';
import { getNumberSetting } from './settings';
import type { Collection } from '@khef/kvec';

const log = workerLogger.child({ component: 'vector-sync' });

const SYNC_INTERVAL_MS = 30_000; // 30 seconds
const DEFAULT_BATCH_SIZE = 50;

/**
 * Optional load guard (DBG-002 Phase 3). When `vector.pauseUnderLoad` is set to a
 * positive number, a sync cycle is skipped whenever the 1-minute load average
 * exceeds `value × os.cpus().length`. The value is a MULTIPLIER of core count —
 * not an absolute loadavg — so the same setting is portable across machines with
 * different core counts (loadavg 8 is meltdown on 4 cores, routine on 16).
 *
 * Default OFF (unset / <= 0): the embed semaphore + server-retry already bound the
 * stampede deterministically; this guard only helps when OTHER processes are the
 * pressure source, which is per-machine knowledge. A skipped cycle is logged at
 * WARN and re-checked on the next normal cadence, so recovery is automatic when
 * load drops — no latch, no manual reset.
 *
 * Returns the multiplier, or null when disabled / unparseable.
 */
async function loadPauseMultiplier(): Promise<number | null> {
  // getNumberSetting is cached (5s TTL) and returns the default when the key is
  // absent/blank/unparseable. Default 0 = off; loadGuardTrips treats <= 0 as off.
  const n = await getNumberSetting('vector.pauseUnderLoad', 0);
  return n > 0 ? n : null;
}

/**
 * Pure threshold decision: does a 1-min load average trip the guard for the given
 * multiplier and core count? `multiplier` null/≤0 disables the guard. Exported for
 * unit testing the portable-across-core-counts math.
 */
export function loadGuardTrips(
  load1: number,
  multiplier: number | null,
  cores: number
): boolean {
  if (multiplier === null || multiplier <= 0) return false;
  return load1 > multiplier * Math.max(1, cores);
}

/**
 * True when the load guard is enabled and the 1-minute load average currently
 * exceeds the configured multiple of the core count. Logs a WARN with the
 * numbers when it trips so a paused cycle is visible, not silent.
 */
async function shouldPauseForLoad(): Promise<boolean> {
  const multiplier = await loadPauseMultiplier();
  if (multiplier === null) return false;
  const cores = Math.max(1, os.cpus().length);
  const load1 = os.loadavg()[0];
  if (loadGuardTrips(load1, multiplier, cores)) {
    log.warn(
      { load1: Number(load1.toFixed(2)), threshold: multiplier * cores, multiplier, cores },
      'Vector sync cycle skipped — 1-min load average over pauseUnderLoad threshold'
    );
    return true;
  }
  return false;
}

/**
 * True when a memory has real content to embed. Empty or whitespace-only
 * content produces no embeddable chunks; such memories are marked synced and
 * skipped so they don't loop through the embed phase forever.
 */
export function hasEmbeddableContent(content: string | null | undefined): boolean {
  return content != null && content.trim().length > 0;
}

export interface SyncResult {
  embedded: number;
  deleted: number;
  errors: number;
  /**
   * Memories left unembedded because a transient failure (embed server busy or
   * absent) cut the embed phase short. Non-zero explains a low `embedded` count:
   * the work wasn't skipped or lost, it's still pending for the next cycle.
   */
  skippedTransient: number;
}

interface PendingMemory {
  id: string;
  project_id: string;
  type_name: string;
  content: string;
}

let syncInterval: NodeJS.Timeout | null = null;
let isRunning = false;

/**
 * Query memories that need embedding (new or updated since last sync).
 */
async function getMemoriesNeedingSync(batchSize: number): Promise<PendingMemory[]> {
  const result = await pool.query<PendingMemory>(`
    SELECT
      m.id,
      m.project_id,
      mt.name as type_name,
      m.content
    FROM memories m
    JOIN memory_types mt ON mt.id = m.memory_type_id
    LEFT JOIN memory_types mt_parent ON mt_parent.id = mt.parent_id
    WHERE (m.vector_synced_at IS NULL OR m.vector_synced_at < m.updated_at)
      AND mt.name != 'canvas'
      AND COALESCE(mt_parent.name, '') != 'canvas'
    ORDER BY m.updated_at ASC
    LIMIT $1
  `, [batchSize]);

  return result.rows;
}

/**
 * Get memory IDs from the delete queue.
 */
async function getDeleteQueue(batchSize: number): Promise<string[]> {
  const result = await pool.query<{ memory_id: string }>(`
    SELECT memory_id FROM vector_delete_queue
    ORDER BY created_at ASC
    LIMIT $1
  `, [batchSize]);

  return result.rows.map((r) => r.memory_id);
}

/**
 * Phase 1: Embed + store memories into kvec.
 * Each memory is chunked, embedded, and stored in a single step.
 */
async function runEmbedPhase(
  collection: Collection,
  batchSize: number
): Promise<{ embedded: number; errors: number; skippedTransient: number }> {
  // skippedTransient: memories left unprocessed because a transient failure cut
  // the cycle short. Surfaced so a log reader understands why `embedded` is low.
  const result = { embedded: 0, errors: 0, skippedTransient: 0 };

  const pending = await getMemoriesNeedingSync(batchSize);
  if (pending.length === 0) return result;

  log.info({ count: pending.length }, 'Embedding memories');

  for (const memory of pending) {
    try {
      // A memory with empty/whitespace-only content produces no embeddable
      // chunks. Mark it synced and skip so it doesn't get retried on every
      // cycle forever (the embed used to throw before vector_synced_at was
      // updated, so the same empty memory reappeared each pass).
      if (!hasEmbeddableContent(memory.content)) {
        await pool.query(
          'UPDATE memories SET vector_synced_at = NOW() WHERE id = $1',
          [memory.id]
        );
        continue;
      }

      await collection.ingestContent(memory.id, memory.content, {
        language: 'text',
        metadata: {
          memory_id: memory.id,
          project_id: memory.project_id,
          type: memory.type_name,
        },
      });

      await pool.query(
        'UPDATE memories SET vector_synced_at = NOW() WHERE id = $1',
        [memory.id]
      );

      result.embedded++;
    } catch (err) {
      result.errors++;

      // Transient failures (embed server busy under load or absent — DBG-002
      // Phase 3) must NOT be parked: the memory is healthy, the infra is the
      // problem. Leave vector_synced_at untouched so the memory stays pending and
      // a later cycle retries it. Parking here would create a silent permanent gap
      // for any memory whose content is never edited again.
      //
      // BREAK, don't continue: a transient failure is a GLOBAL condition (the same
      // server is busy/absent for every memory), so running the remaining batch
      // memories through the full retry-with-backoff would just hammer the box we
      // are trying to relieve. End the cycle; the next cadence tick retries the
      // whole pending set once the server has had time to recover.
      if (isTransientEmbedError(err)) {
        // Everything not yet embedded or errored is skipped-this-cycle so the
        // cut-short is visible in the cycle-complete log. The triggering memory is
        // already counted in `errors` (errors++ ran above), so it is NOT in this
        // count — but embedded + errors + skippedTransient still equals the batch.
        result.skippedTransient = pending.length - result.embedded - result.errors;
        log.warn(
          { err, memoryId: memory.id, skippedTransient: result.skippedTransient },
          'Transient embed failure (server busy/absent); ending cycle early, will retry next tick'
        );
        break;
      }

      log.error({ err, memoryId: memory.id }, 'Error embedding memory');

      // Park a NON-transient (data-shaped / poison) failure instead of retrying
      // it every cycle forever. Stamping vector_synced_at removes it from the
      // pending set until its content is next edited (updated_at moves past the
      // stamp), at which point embedding is attempted again. Without this, one
      // poison memory errors on every cycle indefinitely (DBG-001).
      try {
        await pool.query(
          'UPDATE memories SET vector_synced_at = NOW() WHERE id = $1',
          [memory.id]
        );
        log.warn(
          { memoryId: memory.id },
          'Memory parked after embed failure; will retry when its content changes'
        );
      } catch (parkErr) {
        log.error({ err: parkErr, memoryId: memory.id }, 'Failed to park memory after embed failure');
      }
    }
  }

  return result;
}

/**
 * Phase 2: Process delete queue — remove from kvec.
 */
async function runDeletePhase(
  collection: Collection,
  batchSize: number
): Promise<{ deleted: number; errors: number }> {
  const result = { deleted: 0, errors: 0 };

  const deleteIds = await getDeleteQueue(batchSize);

  for (const memoryId of deleteIds) {
    try {
      await collection.deleteDocument(memoryId);
      await pool.query('DELETE FROM vector_delete_queue WHERE memory_id = $1', [memoryId]);
      result.deleted++;
    } catch (err) {
      log.error({ err, memoryId }, 'Error deleting memory from kvec');
      result.errors++;
    }
  }

  return result;
}

/**
 * Run a complete sync cycle (both phases).
 */
export async function runSyncCycle(): Promise<SyncResult> {
  const result: SyncResult = { embedded: 0, deleted: 0, errors: 0, skippedTransient: 0 };

  // Optional load guard: skip this cycle entirely when the box is over the
  // configured load threshold. Returns an empty result; the next cadence tick
  // re-checks, so the backlog drains automatically once load falls.
  if (await shouldPauseForLoad()) {
    return result;
  }

  const collection = await getMemoriesCollection();

  // Phase 1: Embed + store
  const embedResult = await runEmbedPhase(collection, DEFAULT_BATCH_SIZE);
  result.embedded = embedResult.embedded;
  result.errors += embedResult.errors;
  result.skippedTransient = embedResult.skippedTransient;

  // Phase 2: Process deletes
  const deleteResult = await runDeletePhase(collection, DEFAULT_BATCH_SIZE);
  result.deleted = deleteResult.deleted;
  result.errors += deleteResult.errors;

  if (result.embedded > 0 || result.deleted > 0 || result.errors > 0 || result.skippedTransient > 0) {
    log.info(result, 'Cycle complete');
  }

  return result;
}

/**
 * Check if vector sync is enabled via settings.
 */
async function isVectorEnabled(): Promise<boolean> {
  const result = await pool.query<{ value: string }>(
    `SELECT value FROM settings WHERE key = 'vector.enabled'`
  );
  return result.rows.length > 0 && result.rows[0].value === 'true';
}

/**
 * Start the background sync worker.
 */
export async function startVectorSyncWorker(): Promise<void> {
  if (syncInterval) {
    log.info('Worker already running');
    return;
  }

  const enabled = await isVectorEnabled();
  if (!enabled) {
    log.info('Vector sync disabled, worker not started');
    return;
  }

  log.info({ interval: SYNC_INTERVAL_MS }, 'Worker started');

  // Run immediately on start
  if (!isRunning) {
    isRunning = true;
    try {
      await runSyncCycle();
    } finally {
      isRunning = false;
    }
  }

  // Schedule periodic sync
  syncInterval = setInterval(async () => {
    if (isRunning) {
      log.debug('Previous cycle still running, skipping');
      return;
    }

    isRunning = true;
    try {
      const enabled = await isVectorEnabled();
      if (!enabled) {
        log.info('Vector sync disabled, stopping worker');
        stopVectorSyncWorker();
        return;
      }

      await runSyncCycle();
    } catch (err) {
      log.error({ err }, 'Error in sync cycle');
    } finally {
      isRunning = false;
    }
  }, SYNC_INTERVAL_MS);
}

/**
 * Stop the background sync worker.
 */
export function stopVectorSyncWorker(): void {
  if (syncInterval) {
    clearInterval(syncInterval);
    syncInterval = null;
    log.info('Worker stopped');
  }
}

/**
 * Check if the worker is currently running.
 */
export function isWorkerRunning(): boolean {
  return syncInterval !== null;
}

/**
 * Get sync status (pending counts).
 */
export async function getSyncStatus(): Promise<{
  pending_sync: number;
  delete_queue_count: number;
  worker_running: boolean;
}> {
  const [syncResult, deleteResult] = await Promise.all([
    pool.query<{ count: string }>(`
      SELECT COUNT(*) as count FROM memories m
      JOIN memory_types mt ON mt.id = m.memory_type_id
      LEFT JOIN memory_types mt_parent ON mt_parent.id = mt.parent_id
      WHERE (m.vector_synced_at IS NULL OR m.vector_synced_at < m.updated_at)
        AND mt.name != 'canvas'
        AND COALESCE(mt_parent.name, '') != 'canvas'
    `),
    pool.query<{ count: string }>(`
      SELECT COUNT(*) as count FROM vector_delete_queue
    `),
  ]);

  return {
    pending_sync: parseInt(syncResult.rows[0].count, 10),
    delete_queue_count: parseInt(deleteResult.rows[0].count, 10),
    worker_running: isWorkerRunning(),
  };
}

/**
 * Trigger an immediate sync (for manual sync endpoint).
 */
export async function triggerImmediateSync(options?: {
  projectId?: string;
  force?: boolean;
}): Promise<SyncResult> {
  const enabled = await isVectorEnabled();
  if (!enabled) {
    throw new Error('Vector sync is not enabled');
  }

  // If force, reset vector_synced_at to trigger re-embedding
  if (options?.force) {
    if (options.projectId) {
      await pool.query(
        `UPDATE memories SET vector_synced_at = NULL WHERE project_id = $1`,
        [options.projectId]
      );
    } else {
      await pool.query(`UPDATE memories SET vector_synced_at = NULL`);
    }
  }

  // Run sync cycles until no more pending
  const totalResult: SyncResult = { embedded: 0, deleted: 0, errors: 0, skippedTransient: 0 };

  let cycleResult: SyncResult;
  do {
    cycleResult = await runSyncCycle();
    totalResult.embedded += cycleResult.embedded;
    totalResult.deleted += cycleResult.deleted;
    totalResult.errors += cycleResult.errors;
    totalResult.skippedTransient += cycleResult.skippedTransient;
    // Stop if a transient failure cut the cycle short — don't spin a drain loop
    // hammering a busy/absent server; the background cadence will retry later.
    if (cycleResult.skippedTransient > 0) break;
  } while (cycleResult.embedded > 0 || cycleResult.deleted > 0);

  return totalResult;
}
