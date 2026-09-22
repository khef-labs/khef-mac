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
  session_id: string;
  identity_id: string | null;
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
      // One session identifier now: sessions.id. Not all are UUID-shaped -- subagent
      // transcripts use an agent-<hex> form -- so the column stays varchar.
      sessionFilter = 's.id = $1';
    }
    params.push(threshold);
    const thresholdParamIdx = params.length;

    // Identity-aware candidate set:
    // - named identities aggregate all member snapshots and emit one match for
    //   the current holder so auto-consolidate does not fire per member.
    // - sessions outside any identity preserve the old per-session behavior.
    //
    // Pending/running/queued summary jobs are checked over the same scope.
    const rows = await query<CandidateRow>(
      `WITH scoped_sessions AS (
         SELECT s.id
           FROM sessions s
          WHERE ${sessionFilter}
       ),
       identity_candidates AS (
         SELECT
           si.current_session_id AS session_id,
           si.id AS identity_id,
           COUNT(DISTINCT sss.id)::text AS live_snapshot_count,
           COALESCE(pending.cnt, 0)::text AS pending_runs
         FROM session_identities si
         JOIN session_identity_members sim ON sim.identity_id = si.id
         JOIN scoped_sessions scoped ON scoped.id = sim.session_id
         LEFT JOIN session_summary_snapshots sss
                ON (sss.identity_id = si.id OR (sss.identity_id IS NULL AND sss.session_id = sim.session_id))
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
              AND ji.ref_id IN (
                SELECT sim2.session_id
                  FROM session_identity_members sim2
                 WHERE sim2.identity_id = si.id
              )
              AND jr.status IN ('pending', 'running', 'queued')
         ) pending ON true
        WHERE si.current_session_id IS NOT NULL
        GROUP BY si.id, si.current_session_id, pending.cnt
       ),
       legacy_candidates AS (
         SELECT
           s.id AS session_id,
           NULL::uuid AS identity_id,
           COUNT(sss.id)::text AS live_snapshot_count,
           COALESCE(pending.cnt, 0)::text AS pending_runs
         FROM scoped_sessions s
         LEFT JOIN session_identity_members sim ON sim.session_id = s.id
         LEFT JOIN session_summary_snapshots sss
                ON sss.session_id = s.id
               AND sss.identity_id IS NULL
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
        WHERE sim.session_id IS NULL
        GROUP BY s.id, pending.cnt
       )
       SELECT session_id::text, identity_id::text, live_snapshot_count, pending_runs
         FROM identity_candidates
        WHERE live_snapshot_count::int > $${thresholdParamIdx}
       UNION ALL
       SELECT session_id::text, identity_id::text, live_snapshot_count, pending_runs
         FROM legacy_candidates
        WHERE live_snapshot_count::int > $${thresholdParamIdx}`,
      params
    );

    const matches: ConditionMatch[] = [];
    for (const row of rows) {
      if ((parseInt(row.pending_runs, 10) || 0) > 0) continue;
      const liveCount = parseInt(row.live_snapshot_count, 10) || 0;
      if (liveCount <= threshold) continue;

      matches.push({
        dedupeKey: row.identity_id ? `identity:${row.identity_id}` : `session:${row.session_id}`,
        override: {
          job_type: 'session_summary',
          mode: 'consolidate',
          session_id: row.session_id,
        },
      });
    }
    return matches;
  },
};
