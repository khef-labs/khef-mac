import { getClient } from '../../db/client';

export const JOB_RETENTION_MS = 24 * 60 * 60_000;
export const CLEANUP_INTERVAL_MS = 60 * 60_000;
const BATCH_SIZE = 500;

/** Bounded hourly cleanup. Summaries and usage survive via SET NULL FKs.
 * Locks both jobs and runs so a concurrent retry cannot become active while
 * deletion is being decided. Locked runs are skipped until the next sweep.
 */
export async function cleanupJobHistory(now = new Date()): Promise<{ jobs: number; scheduleFires: number; triggerFires: number }> {
  const client = await getClient();
  const cutoff = new Date(now.getTime() - JOB_RETENTION_MS);
  try {
    await client.query('BEGIN');
    const archiveConstraint = await client.query(`
      SELECT 1 FROM pg_constraint
       WHERE conrelid = 'public.session_summary_snapshots'::regclass
         AND confrelid = 'kdag.job_runs'::regclass AND contype = 'f' AND confdeltype = 'n'`);
    if (!archiveConstraint.rowCount) {
      throw new Error('Job cleanup requires the summary snapshot decoupling migration (ON DELETE SET NULL).');
    }
    const candidates = await client.query<{ id: string }>(`
      SELECT j.id FROM kdag.jobs j
       WHERE EXISTS (SELECT 1 FROM kdag.job_runs r WHERE r.job_id = j.id)
         AND NOT EXISTS (SELECT 1 FROM kdag.job_runs r WHERE r.job_id = j.id
           AND (r.status NOT IN ('completed', 'failed', 'canceled') OR r.completed_at IS NULL OR r.completed_at >= $1))
         AND NOT EXISTS (SELECT 1 FROM kdag.job_queue q WHERE q.job_id = j.id)
       ORDER BY j.created_at LIMIT $2 FOR UPDATE OF j SKIP LOCKED`, [cutoff, BATCH_SIZE]);
    const ids = candidates.rows.map(row => row.id);
    const locked = await client.query<{ id: string }>(`
      SELECT id FROM kdag.job_runs WHERE job_id = ANY($1::uuid[])
       ORDER BY id FOR UPDATE SKIP LOCKED`, [ids]);
    const removed = await client.query(`
      DELETE FROM kdag.jobs j WHERE j.id = ANY($1::uuid[])
        AND NOT EXISTS (SELECT 1 FROM kdag.job_runs r WHERE r.job_id = j.id
          AND (NOT (r.id = ANY($2::uuid[])) OR r.status NOT IN ('completed', 'failed', 'canceled')
               OR r.completed_at IS NULL OR r.completed_at >= $3))
        AND NOT EXISTS (SELECT 1 FROM kdag.job_queue q WHERE q.job_id = j.id)
      RETURNING j.id`, [ids, locked.rows.map(row => row.id), cutoff]);

    // Retain one occurrence per schedule: catch-up timing uses that anchor.
    // Claimed fires and history still attached to retained jobs stay intact.
    const schedules = await client.query(`
      DELETE FROM kdag.schedule_fires WHERE id IN (
        SELECT f.id FROM kdag.schedule_fires f
         WHERE f.status <> 'claimed' AND f.resolved_at < $1 AND f.job_id IS NULL
           AND f.occurrence_at < (SELECT MAX(a.occurrence_at) FROM kdag.schedule_fires a WHERE a.schedule_id = f.schedule_id)
         ORDER BY f.resolved_at LIMIT $2 FOR UPDATE OF f SKIP LOCKED
      ) RETURNING id`, [cutoff, BATCH_SIZE * 10]);
    // Notification fires are permanent cycle-dedupe state. Job trigger windows
    // may be longer than retention, so keep the currently effective window too.
    const triggers = await client.query(`
      DELETE FROM kdag.trigger_fires WHERE id IN (
        SELECT f.id FROM kdag.trigger_fires f JOIN kdag.triggers t ON t.id = f.trigger_id
         WHERE f.status <> 'claimed' AND f.resolved_at < $1 AND f.job_id IS NULL
           AND t.action_type = 'kdag_job'
           AND f.debounce_window_start + make_interval(secs => t.debounce_seconds) <= $2
         ORDER BY f.resolved_at LIMIT $3 FOR UPDATE OF f SKIP LOCKED
      ) RETURNING id`, [cutoff, now, BATCH_SIZE * 10]);
    await client.query('COMMIT');
    return { jobs: removed.rowCount ?? 0, scheduleFires: schedules.rowCount ?? 0, triggerFires: triggers.rowCount ?? 0 };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
