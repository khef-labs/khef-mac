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
 *   - NOT already summarized this cycle, by EITHER staleness path:
 *       * no current summary (first crossing), OR
 *       * a session_compactions row exists with
 *         chunk_index >= current_summary.chunk_count  (a /compact landed after
 *         the last summary → fresh cycle). Uses the Phase-0-corrected chunk_count.
 *       * OR the transcript has grown >= stale_growth_chunks past the summary's
 *         coverage boundary with no compaction at all (growth staleness).
 *   - AND no /compact landed within recent_compaction_suppress_seconds.
 *
 * Why the growth path exists: measuring staleness by compaction alone means the
 * advisory can only arm AFTER a /compact, which is after the moment it exists to
 * warn about. A session that summarized at chunk 40 and grew to 300 without
 * compacting has a summary just as stale, and used to get no warning at all —
 * then got one immediately after compacting, when the advice was useless. The
 * suppression window closes the other half of that: once the user has compacted,
 * the advisory stays quiet instead of advising the thing they just did.
 *
 * Config: {
 *   scope?: 'all-active' | 'session', session_id?, assistant_handle?,
 *   threshold_tokens?,            // level gate, default 650000
 *   regrowth_step_fraction?,      // re-remind every this*threshold of growth,
 *                                 // repeatedly; default 0.25, 0 disables
 *   stale_growth_chunks?,         // growth-staleness boundary, default 25, 0 disables
 *   recent_compaction_suppress_seconds?, // default 900, 0 disables
 * }
 *
 * dedupe_key (cycle identity, NOT a debounce window):
 *   session:<id>:summary:<summary_id|none>:compaction:<latest_compaction_idx|none>:threshold:<n>:step:<k>:growth:<g|none>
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
// Growth-staleness path: a summary stops "covering the cycle" once the
// transcript has grown this many chunks past the summary's coverage boundary,
// even if no /compact has landed. Without this the advisory can only arm AFTER a
// compaction — i.e. after the moment it exists to warn about. 0 disables it.
const DEFAULT_STALE_GROWTH_CHUNKS = 25;
// Recent-compaction suppression: if a /compact landed within this many seconds,
// the user has already acted on the advice. Advising now is the post-/compact
// false alarm. 0 disables the suppression.
const DEFAULT_RECENT_COMPACTION_SUPPRESS_SECONDS = 900;

interface SessionContextThresholdConfig {
  scope?: 'all-active' | 'session';
  session_id?: string;
  threshold_tokens?: number;
  assistant_handle?: string;
  /** Re-remind every (regrowth_step_fraction * threshold_tokens) of growth past
   *  the threshold, repeatedly. Default 0.25. 0 disables it (negative is
   *  rejected by validateConfig). */
  regrowth_step_fraction?: number;
  /** Advise when the transcript has grown this many chunks past the current
   *  summary's coverage, even with no /compact. Default 25. 0 disables. */
  stale_growth_chunks?: number;
  /** Suppress the advisory when a /compact landed within this many seconds —
   *  the user already acted. Default 900. 0 disables. */
  recent_compaction_suppress_seconds?: number;
}

interface CandidateRow {
  session_id: string;
  nickname: string | null;
  name: string | null;
  context_window_tokens: string | null;
  current_summary_id: string | null;
  current_summary_chunk_count: number | null;
  current_summary_created_at: string | null;
  latest_compaction_chunk_index: number | null;
  latest_compaction_event_at: string | null;
  latest_compaction_at: string | null;
  chunks_now: number | null;
  context_tokens_at: string | null;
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

/**
 * Has the transcript grown well past what the current summary covers, with no
 * /compact needed to prove it? This is the second staleness path, and the one
 * that lets the advisory arm BEFORE a compaction.
 *
 * isFreshCycle measures staleness purely by compaction index, so a session that
 * summarized at chunk 40 and grew to chunk 300 without compacting looks
 * "covered" and stays silent — the summary is just as stale, and the user gets
 * no warning until they compact, at which point the advice is too late to act
 * on. Growth past the boundary is the direct signal.
 *
 * Returns false when the boundary or the current chunk count is unknown (a
 * legacy NULL chunk_count, or a session with no synced chunks): an advisory
 * must not fire on uncertainty.
 */
function hasGrownStale(row: CandidateRow, staleGrowthChunks: number): boolean {
  if (staleGrowthChunks <= 0) return false;
  const boundary = row.current_summary_chunk_count;
  const chunksNow = row.chunks_now;
  if (boundary === null || chunksNow === null) return false;
  return chunksNow - boundary >= staleGrowthChunks;
}

/**
 * Did a /compact land within the suppression window? If so the user has already
 * done the thing the advisory asks for, and firing now is the post-/compact
 * false alarm Roger reported: the alert arrives while catching up after the
 * compact, advising a compact that just happened.
 *
 * Prefers event_at (when the compaction actually happened) and falls back to
 * created_at (when the sync recorded it) since event_at is nullable.
 */
function compactedRecently(row: CandidateRow, suppressSeconds: number, nowMs: number): boolean {
  if (suppressSeconds <= 0) return false;
  const stamp = row.latest_compaction_event_at ?? row.latest_compaction_at;
  if (!stamp) return false;
  const stampMs = Date.parse(stamp);
  if (!Number.isFinite(stampMs)) return false;
  return nowMs - stampMs <= suppressSeconds * 1000;
}

/**
 * Is the stored context_window_tokens reading older than the latest compaction?
 *
 * sessions.context_window_tokens is written by session-sync on a cadence, not in
 * real time. Right after a /compact the live window drops, but the column still
 * holds the pre-compact high until a fresh usage payload overwrites it. Quoting
 * that number tells the user they are at 745k when they are at 377k. When the
 * reading predates the compaction we cannot trust it, so the payload carries
 * null and the notification omits the figure rather than stating a wrong one.
 */
function tokenReadingIsStale(row: CandidateRow): boolean {
  const readAt = row.context_tokens_at;
  const compactedAt = row.latest_compaction_event_at ?? row.latest_compaction_at;
  if (!readAt || !compactedAt) return false;
  const readMs = Date.parse(readAt);
  const compactedMs = Date.parse(compactedAt);
  if (!Number.isFinite(readMs) || !Number.isFinite(compactedMs)) return false;
  return readMs < compactedMs;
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
    if (config.stale_growth_chunks !== undefined) {
      if (
        typeof config.stale_growth_chunks !== 'number' ||
        !Number.isFinite(config.stale_growth_chunks) ||
        config.stale_growth_chunks < 0
      ) {
        return 'stale_growth_chunks must be a number >= 0 (0 disables the growth-staleness path)';
      }
    }
    if (config.recent_compaction_suppress_seconds !== undefined) {
      if (
        typeof config.recent_compaction_suppress_seconds !== 'number' ||
        !Number.isFinite(config.recent_compaction_suppress_seconds) ||
        config.recent_compaction_suppress_seconds < 0
      ) {
        return 'recent_compaction_suppress_seconds must be a number >= 0 (0 disables the suppression)';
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
    const staleGrowthChunks =
      typeof config.stale_growth_chunks === 'number' && config.stale_growth_chunks >= 0
        ? config.stale_growth_chunks
        : DEFAULT_STALE_GROWTH_CHUNKS;
    const suppressSeconds =
      typeof config.recent_compaction_suppress_seconds === 'number' &&
      config.recent_compaction_suppress_seconds >= 0
        ? config.recent_compaction_suppress_seconds
        : DEFAULT_RECENT_COMPACTION_SUPPRESS_SECONDS;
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
      // One session identifier now: sessions.id (varchar; not always UUID-shaped).
      sessionFilter = `s.id = $${params.length}`;
    }
    params.push(threshold);
    const thresholdIdx = params.length;

    // One row per candidate active session. The level gate, in-flight guard, and
    // cycle markers (current summary id/chunk_count, latest compaction index) are
    // all resolved here so the JS pass below is pure predicate evaluation.
    const rows = await query<CandidateRow>(
      `SELECT
           s.id AS session_id,
           s.nickname,
           s.name,
           s.context_window_tokens::text       AS context_window_tokens,
           cur.current_summary_id,
           cur.current_summary_chunk_count,
           cur.current_summary_created_at,
           comp.latest_compaction_chunk_index,
           comp.latest_compaction_event_at,
           comp.latest_compaction_at,
           chunks.chunks_now,
           s.updated_at::text                   AS context_tokens_at,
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
                  sc.event_at    AS latest_compaction_event_at,
                  sc.created_at  AS latest_compaction_at
             FROM session_compactions sc
            WHERE sc.session_id = s.id
            ORDER BY sc.chunk_index DESC
            LIMIT 1
         ) comp ON true
         LEFT JOIN LATERAL (
           -- Current synced chunk count — the growth side of the growth-staleness
           -- check. Compared against the summary's chunk_count boundary.
           SELECT COUNT(*)::int AS chunks_now
             FROM session_chunks sck
            WHERE sck.session_id = s.id
         ) chunks ON true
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
    const nowMs = Date.now();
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
      let staleReason: 'no-summary' | 'compaction' | 'growth' = 'no-summary';
      if (hasSummary) {
        // Two independent staleness paths. Compaction: a /compact landed past
        // the summary's coverage boundary. Growth: the transcript has grown well
        // past that boundary with no compaction at all — the path that lets this
        // advisory arm BEFORE the user compacts, which is the point of it.
        if (isFreshCycle(row)) {
          staleReason = 'compaction';
        } else if (hasGrownStale(row, staleGrowthChunks)) {
          staleReason = 'growth';
        } else {
          continue;
        }
      }

      // The user just compacted — they already did what this advisory asks for.
      // Firing now produces the post-/compact false alarm (the advice arrives
      // after the action, quoting a pre-compact number). Stay quiet; if context
      // climbs again the level gate and regrowth step re-arm normally.
      if (compactedRecently(row, suppressSeconds, nowMs)) {
        log.debug(
          { sessionId: row.session_id, suppressSeconds },
          'session_context_threshold: suppressed — /compact landed within the suppression window'
        );
        continue;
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
      // A stale reading (written before the latest compaction) must not be
      // quoted as the current fill — that is how "at 745k" reached the user when
      // the window had already dropped to 377k. Send null and let the
      // notification omit the figure rather than state a wrong one.
      const reportedTokens = tokenReadingIsStale(row) ? null : tokens;

      // Growth staleness advances the cycle on its own, so the key carries the
      // growth band too. Without it, a session growing past the boundary with no
      // compaction would reuse one key forever and alert exactly once.
      const growthKey =
        staleReason === 'growth' && staleGrowthChunks > 0 && row.chunks_now !== null &&
        row.current_summary_chunk_count !== null
          ? String(Math.floor((row.chunks_now - row.current_summary_chunk_count) / staleGrowthChunks))
          : 'none';

      matches.push({
        dedupeKey: `session:${row.session_id}:summary:${summaryKey}:compaction:${compactionKey}:threshold:${threshold}:step:${step}:growth:${growthKey}`,
        notification: {
          sessionId: row.session_id,
          sessionNickname: row.nickname,
          sessionName: row.name,
          contextWindowTokens: reportedTokens,
          thresholdTokens: threshold,
        },
      });
    }
    return matches;
  },
};
