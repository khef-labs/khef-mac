/**
 * session_context_threshold evaluator (auto-summarize v2, Phase 1 — advisory).
 *
 * Matches active sessions whose live context window has crossed a token LEVEL
 * and that have NOT yet been summarized in the current cycle. A match is an
 * ADVISORY ("you should summarize before /compact"), never a job — see the
 * notification action branch in processTriggers. The name deliberately avoids
 * "token_count" / "watermark" / "window delta" (the removed auto-fire
 * apparatus): this is a level gate plus a bounded regrowth re-reminder.
 *
 * Per-session predicate (all reads at evaluation time, no stored state):
 *   - session.status = 'active'
 *   - assistant matches (assistant_handle, default claude-code)
 *   - context_window_tokens >= threshold_tokens (LEVEL gate; default 650000)
 *   - no pending/running/queued session_summary job (in-flight guard)
 *   - NOT already summarized this cycle:
 *       * no current summary (first crossing), OR
 *       * a session_compactions row exists with
 *         chunk_index >= current_summary.chunk_count  (a /compact landed after
 *         the last summary → fresh cycle). Uses the Phase-0-corrected chunk_count.
 *
 * Config: {
 *   scope?: 'all-active' | 'session', session_id?, assistant_handle?,
 *   threshold_tokens?,            // level gate, default 650000
 *   regrowth_step_fraction?,      // re-remind every this*threshold of growth,
 *                                 // repeatedly; default 0.25, 0 disables
 * }
 *
 * dedupe_key (cycle identity, NOT a debounce window):
 *   session:<id>:summary:<summary_id|none>:compaction:<latest_compaction_idx|none>:threshold:<n>:step:<k>
 * where step = floor((tokens - threshold) / (regrowth_step_fraction * threshold)).
 * A new summary, a new compaction, a CHANGED threshold, or advancing into the
 * next regrowth band each changes the key → exactly one fresh advisory per band.
 * (threshold is in the key so editing the threshold re-arms — otherwise raising
 * it and crossing the new value reused the prior cycle's key and was swallowed.)
 * The notification branch in processTriggers treats the debounce window as
 * non-participating for this action so a long-lived first-crossing match is not
 * re-notified every window — only a key change re-fires.
 */

import { query } from '../../../db/client';
import { logger } from '../../../lib/logger';
import type { ConditionEvaluator, ConditionMatch } from './types';

const log = logger.child({ component: 'cond-session-context-threshold' });

const DEFAULT_THRESHOLD_TOKENS = 650000;
const DEFAULT_ASSISTANT = 'claude-code';
// After the threshold crossing, re-remind once context grows by this fraction of
// the threshold, repeatedly (1x, 2x, ... steps above the threshold). Default
// 0.25 = re-remind every +25% of the threshold. Set to 0 to disable the
// regrowth re-reminder (single alert at the threshold only).
const DEFAULT_REGROWTH_STEP_FRACTION = 0.25;

interface SessionContextThresholdConfig {
  scope?: 'all-active' | 'session';
  session_id?: string;
  threshold_tokens?: number;
  assistant_handle?: string;
  /** Re-remind every (regrowth_step_fraction * threshold_tokens) of growth past
   *  the threshold, repeatedly. Default 0.25. 0 disables it (negative is
   *  rejected by validateConfig). */
  regrowth_step_fraction?: number;
}

interface CandidateRow {
  id: string;
  session_id: string;
  nickname: string | null;
  name: string | null;
  context_window_tokens: string | null;
  current_summary_id: string | null;
  current_summary_chunk_count: number | null;
  current_summary_created_at: string | null;
  latest_compaction_chunk_index: number | null;
  latest_compaction_event_at: string | null;
  pending_runs: string;
}

/**
 * Has a /compact landed since the current summary's coverage — i.e. is this a
 * fresh cycle the summary doesn't cover? Called only when a current summary
 * exists.
 *
 *   - chunk_count present (Phase-0 path): the summary's coverage boundary is
 *     known. Fresh iff latest compaction chunk_index >= that boundary.
 *   - chunk_count NULL (legacy snapshot predating Phase 0): we cannot trust a
 *     chunk boundary. Fall back to time: fresh iff the latest compaction's
 *     event_at is at/after the summary's created_at. If either timestamp is
 *     missing we cannot prove a fresh cycle → do NOT re-arm (advisory must not
 *     fire on uncertainty; the user still has the existing summary as a cue).
 */
function isFreshCycle(row: CandidateRow): boolean {
  const boundary = row.current_summary_chunk_count;
  if (boundary !== null) {
    const latestCompaction = row.latest_compaction_chunk_index;
    return latestCompaction !== null && latestCompaction >= boundary;
  }
  // Legacy NULL chunk_count → time-based fallback.
  const eventAt = row.latest_compaction_event_at;
  const summaryAt = row.current_summary_created_at;
  if (!eventAt || !summaryAt) return false;
  const eventMs = Date.parse(eventAt);
  const summaryMs = Date.parse(summaryAt);
  if (!Number.isFinite(eventMs) || !Number.isFinite(summaryMs)) return false;
  return eventMs >= summaryMs;
}

export const sessionContextThresholdEvaluator: ConditionEvaluator = {
  type: 'session_context_threshold',
  description:
    'Active sessions whose context window crossed a token level with no fresh summary this cycle — raises an advisory notification (no job)',
  // Advisory-only: matches carry a notification payload, never a job override.
  allowedActionTypes: ['notification'],

  validateConfig(rawConfig: unknown): string | null {
    const config = (rawConfig ?? {}) as SessionContextThresholdConfig;
    if (config.threshold_tokens !== undefined) {
      if (
        typeof config.threshold_tokens !== 'number' ||
        !Number.isFinite(config.threshold_tokens) ||
        config.threshold_tokens <= 0
      ) {
        return 'threshold_tokens must be a positive number when provided';
      }
    }
    if (
      config.scope !== undefined &&
      config.scope !== 'all-active' &&
      config.scope !== 'session'
    ) {
      return `scope must be 'all-active' or 'session' (got '${config.scope}')`;
    }
    if (config.scope === 'session' && !config.session_id) {
      return 'session_id is required when scope is "session"';
    }
    if (config.regrowth_step_fraction !== undefined) {
      if (
        typeof config.regrowth_step_fraction !== 'number' ||
        !Number.isFinite(config.regrowth_step_fraction) ||
        config.regrowth_step_fraction < 0
      ) {
        return 'regrowth_step_fraction must be a number >= 0 (0 disables the regrowth re-reminder)';
      }
    }
    return null;
  },

  async evaluate(rawConfig: unknown): Promise<ConditionMatch[]> {
    const config = (rawConfig ?? {}) as SessionContextThresholdConfig;
    const threshold =
      typeof config.threshold_tokens === 'number' && config.threshold_tokens > 0
        ? config.threshold_tokens
        : DEFAULT_THRESHOLD_TOKENS;
    const regrowthStepFraction =
      typeof config.regrowth_step_fraction === 'number' && config.regrowth_step_fraction > 0
        ? config.regrowth_step_fraction
        : (config.regrowth_step_fraction === 0 ? 0 : DEFAULT_REGROWTH_STEP_FRACTION);
    const assistantHandle = config.assistant_handle || DEFAULT_ASSISTANT;
    const scope = config.scope ?? 'all-active';

    const params: unknown[] = [assistantHandle];
    let sessionFilter = 'TRUE';
    if (scope === 'session') {
      if (!config.session_id) {
        log.warn('session_context_threshold: scope=session requires session_id — no matches');
        return [];
      }
      params.push(config.session_id);
      // Accept either the DB row id (uuid) or the original file UUID (varchar).
      sessionFilter = `(s.id::text = $${params.length} OR s.session_id = $${params.length})`;
    }
    params.push(threshold);
    const thresholdIdx = params.length;

    // One row per candidate active session. The level gate, in-flight guard, and
    // cycle markers (current summary id/chunk_count, latest compaction index) are
    // all resolved here so the JS pass below is pure predicate evaluation.
    const rows = await query<CandidateRow>(
      `SELECT
           s.id,
           s.session_id,
           s.nickname,
           s.name,
           s.context_window_tokens::text       AS context_window_tokens,
           cur.current_summary_id,
           cur.current_summary_chunk_count,
           cur.current_summary_created_at,
           comp.latest_compaction_chunk_index,
           comp.latest_compaction_event_at,
           COALESCE(pending.cnt, 0)::text       AS pending_runs
         FROM sessions s
         JOIN assistants a ON a.id = s.assistant_id
         LEFT JOIN LATERAL (
           SELECT sss.id  AS current_summary_id,
                  sss.chunk_count AS current_summary_chunk_count,
                  sss.created_at  AS current_summary_created_at
             FROM session_summaries ss
             JOIN session_summary_snapshots sss ON sss.id = ss.current_snapshot_id
            WHERE ss.session_id = s.id
         ) cur ON true
         LEFT JOIN LATERAL (
           -- The compaction with the highest chunk_index, and its event_at. Used
           -- as the cycle marker. ORDER BY chunk_index so event_at belongs to the
           -- latest compaction (not MAX over independent columns).
           SELECT sc.chunk_index AS latest_compaction_chunk_index,
                  sc.event_at    AS latest_compaction_event_at
             FROM session_compactions sc
            WHERE sc.session_id = s.id
            ORDER BY sc.chunk_index DESC
            LIMIT 1
         ) comp ON true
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
        WHERE s.status = 'active'
          AND a.handle = $1
          AND ${sessionFilter}
          AND s.context_window_tokens IS NOT NULL
          AND s.context_window_tokens >= $${thresholdIdx}`,
      params
    );

    const matches: ConditionMatch[] = [];
    for (const row of rows) {
      // In-flight guard: a summary is already pending/running/queued for this
      // session — the user will get their summary; nothing to advise.
      if ((parseInt(row.pending_runs, 10) || 0) > 0) continue;

      // "Not already summarized this cycle":
      //   - no current summary  → first crossing, advise.
      //   - a /compact landed at/after the last summary's coverage boundary
      //     (compaction.chunk_index >= current_summary.chunk_count) → fresh
      //     cycle, advise. Uses the Phase-0-corrected chunk_count.
      //   - otherwise the existing summary already covers the current cycle → the
      //     summary itself is the user's compact cue; no advisory.
      const hasSummary = row.current_summary_id !== null;
      if (hasSummary) {
        const freshCycle = isFreshCycle(row);
        if (!freshCycle) continue;
      }

      const summaryKey = row.current_summary_id ?? 'none';
      const compactionKey =
        row.latest_compaction_chunk_index !== null
          ? String(row.latest_compaction_chunk_index)
          : 'none';
      const tokens = parseInt(row.context_window_tokens ?? '0', 10) || 0;

      // Regrowth step: how many full (regrowth_step_fraction * threshold) bands
      // past the threshold the session has grown. 0 at the crossing, 1 at +25%,
      // 2 at +50%, ... Each new band is a fresh alert (re-reminder if the user
      // hasn't compacted); staying within a band is silent. 0 fraction disables
      // it (step stays 0 → only the threshold crossing alerts).
      const step =
        regrowthStepFraction > 0
          ? Math.floor((tokens - threshold) / (regrowthStepFraction * threshold))
          : 0;

      // Cycle identity includes the threshold AND the regrowth step. Changing the
      // threshold, a /compact, or a new summary all start a fresh cycle; within a
      // cycle, each +regrowth_step_fraction of growth re-arms exactly one more
      // alert. (Without threshold in the key, raising the threshold and crossing
      // it would reuse the prior cycle's key and the alert would be swallowed —
      // the bug Roger hit going 512k → 548k.)
      matches.push({
        dedupeKey: `session:${row.id}:summary:${summaryKey}:compaction:${compactionKey}:threshold:${threshold}:step:${step}`,
        notification: {
          sessionDbId: row.id,
          sessionFileUuid: row.session_id,
          sessionNickname: row.nickname,
          sessionName: row.name,
          contextWindowTokens: parseInt(row.context_window_tokens ?? '0', 10) || 0,
          thresholdTokens: threshold,
        },
      });
    }
    return matches;
  },
};
