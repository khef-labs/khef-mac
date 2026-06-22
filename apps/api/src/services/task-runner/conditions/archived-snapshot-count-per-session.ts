/**
 * archived_snapshot_count_per_session evaluator.
 *
 * Matches sessions whose live (non-trashed) archival summary snapshot count
 * exceeds threshold_count AND have no consolidate job already pending/running.
 *
 * The user-facing assumption: consolidation is destructive of standalone
 * snapshot detail, so the threshold should be high enough that the user is
 * unlikely to lose something they cared about. Default of 15 in the seed.
 * The Deleted tab makes this safe to opt into — originals are soft-deleted
 * and restorable until permanently deleted.
 *
 * Config: { scope: 'all' | 'session', session_id?: string, threshold_count: number }
 * dedupe_key: "session:<sessions.id>"
 * override:   { job_type: 'session_summary', mode: 'consolidate', session_id }
 */

import { query } from '../../../db/client';
import { logger } from '../../../lib/logger';
import type { ConditionEvaluator, ConditionMatch } from './types';

const log = logger.child({ component: 'cond-archived-snapshot-count-per-session' });

interface ArchivedSnapshotCountConfig {
  scope?: 'all' | 'session';
  session_id?: string;
  threshold_count?: number;
}

interface CandidateRow {
  id: string;
  live_snapshot_count: string;
  pending_runs: string;
}

export const archivedSnapshotCountPerSessionEvaluator: ConditionEvaluator = {
  type: 'archived_snapshot_count_per_session',
  description: 'Sessions whose live (non-trashed) archived summary snapshot count exceeds a threshold — fires a consolidate job per match',
  // Fires a job; its matches carry a kdag_job override, not a notification payload.
  allowedActionTypes: ['kdag_job'],

  validateConfig(rawConfig: unknown): string | null {
    const config = (rawConfig ?? {}) as ArchivedSnapshotCountConfig;
    if (typeof config.threshold_count !== 'number' ||
        !Number.isFinite(config.threshold_count) ||
        config.threshold_count < 2) {
      return 'threshold_count is required and must be a number >= 2 (consolidating <2 sources is a no-op the backend rejects)';
    }
    if (config.scope !== undefined && config.scope !== 'all' && config.scope !== 'session') {
      return `scope must be 'all' or 'session' (got '${config.scope}')`;
    }
    if (config.scope === 'session' && !config.session_id) {
      return 'session_id is required when scope is "session"';
    }
    return null;
  },

  async evaluate(rawConfig: unknown): Promise<ConditionMatch[]> {
    const config = (rawConfig ?? {}) as ArchivedSnapshotCountConfig;
    const threshold = config.threshold_count;
    if (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold < 2) {
      log.warn({ config }, 'archived_snapshot_count_per_session: invalid threshold_count — no matches');
      return [];
    }
    const scope = config.scope ?? 'all';

    const params: unknown[] = [];
    let sessionFilter = 'TRUE';
    if (scope === 'session') {
      if (!config.session_id) {
        log.warn('archived_snapshot_count_per_session: scope=session requires session_id — no matches');
        return [];
      }
      params.push(config.session_id);
      // Accept either the DB row id (uuid) or the original file UUID (varchar).
      // Cast s.id to text so pg type inference handles the OR cleanly.
      sessionFilter = '(s.id::text = $1 OR s.session_id = $1)';
    }
    params.push(threshold);
    const thresholdParamIdx = params.length;

    // Per session: count of live (non-trashed) archived snapshots, plus a
    // count of pending/running session_summary jobs to gate concurrent
    // consolidates (any session_summary job in flight blocks a new one — the
    // backend rejects with 409 anyway, but skipping here avoids a noisy log).
    const rows = await query<CandidateRow>(
      `SELECT
           s.id,
           COUNT(sss.id)::text             AS live_snapshot_count,
           COALESCE(pending.cnt, 0)::text  AS pending_runs
         FROM sessions s
         LEFT JOIN session_summary_snapshots sss
                ON sss.session_id = s.id
               AND sss.trashed_at IS NULL
         LEFT JOIN LATERAL (
           SELECT COUNT(*) AS cnt
             FROM kdag.job_runs jr
             JOIN kdag.jobs j ON j.id = jr.job_id
             JOIN kdag.job_types jt ON jt.id = j.job_type_id
             JOIN kdag.job_inputs ji ON ji.job_id = j.id
             JOIN kdag.input_types it ON it.id = ji.input_type_id
            WHERE jt.key = 'session_summary'
              AND it.key = 'transcript'
              AND ji.ref_type = 'session'
              AND ji.ref_id = s.id
              AND jr.status IN ('pending', 'running', 'queued')
         ) pending ON true
        WHERE ${sessionFilter}
        GROUP BY s.id, pending.cnt
        HAVING COUNT(sss.id) > $${thresholdParamIdx}`,
      params
    );

    const matches: ConditionMatch[] = [];
    for (const row of rows) {
      if ((parseInt(row.pending_runs, 10) || 0) > 0) continue;
      const liveCount = parseInt(row.live_snapshot_count, 10) || 0;
      if (liveCount <= threshold) continue;

      matches.push({
        dedupeKey: `session:${row.id}`,
        override: {
          job_type: 'session_summary',
          mode: 'consolidate',
          session_id: row.id,
        },
      });
    }
    return matches;
  },
};
