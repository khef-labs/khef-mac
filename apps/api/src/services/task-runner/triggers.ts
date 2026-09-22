/**
 * Trigger processing (Phase B). For each enabled trigger:
 *   1. Look up its evaluator by condition_type. Unknown type → mark
 *      unhealthy + skip. (DOES NOT touch `enabled` — see plan 019ea8cb.)
 *   2. Run the evaluator to get matches. Throw → mark unhealthy + skip.
 *   3. Successful evaluate → mark healthy (clear error fields).
 *   4. For each match, compute a deterministic debounce window start
 *      (floor(now / debounce_seconds) * debounce_seconds) and INSERT a
 *      'claimed' trigger_fires row keyed (trigger_id, dedupe_key, window).
 *      A conflict means this window already fired (or is in flight) — skip.
 *   5. Top-level merge the match override into the trigger's request template
 *      and create+run the kdag job, recording job_id/run_id or the failure.
 *
 * Health is intentionally separate from `enabled`. The worker NEVER writes
 * to `enabled` — that's user intent. is_healthy / last_eval_error /
 * last_eval_error_at / consecutive_eval_errors are worker-owned and
 * surface in the UI so transient pool blips, schema/code skew, and bad
 * config don't durably erase the user's "yes I want this to fire" choice.
 * Recovery is automatic on the next successful evaluate(); no manual
 * toggle required.
 *
 * Mirrors processSchedules: claim-first, create-vs-run failure split, no retry.
 */

import { query, querySingle } from '../../db/client';
import { logger } from '../../lib/logger';
import {
  createAndRunKdagJobFromRequest,
  KdagJobRequestBody,
  KdagJobRequestError,
} from './job-request';
import { getEvaluator } from './conditions';
import { raiseNotification } from '../notifications';
import { postOsBanner } from '../os-notify';
import { getBooleanSetting } from '../settings';
import type { ConditionNotification } from './conditions/types';

const log = logger.child({ component: 'task-runner-triggers' });

export interface ProcessTriggersResult {
  triggersExamined: number;
  matchesFound: number;
  firesClaimed: number;
  firesSkipped: number;
  firesQueued: number;
  firesNotified: number;
  firesFailedToCreate: number;
  firesFailedToRun: number;
}

const EMPTY: ProcessTriggersResult = {
  triggersExamined: 0,
  matchesFound: 0,
  firesClaimed: 0,
  firesSkipped: 0,
  firesQueued: 0,
  firesNotified: 0,
  firesFailedToCreate: 0,
  firesFailedToRun: 0,
};

/**
 * Constant debounce window used for notification (advisory) triggers so the
 * debounce window is NON-PARTICIPATING — dedupe is purely on the cycle-identity
 * dedupe_key. A first-crossing match (no summary, no compaction) keeps the same
 * key indefinitely, so a real wall-clock window would let it re-notify every
 * window after expiry, violating "one advisory per cycle." Pinning the window to
 * the epoch collapses the uniqueness constraint to (trigger_id, dedupe_key).
 */
const NOTIFICATION_WINDOW = new Date(0);

/** Global on/off for the server-side native OS banner on advisory fire. */
const OS_BANNER_TOGGLE_KEY = 'notifications.desktop.os_banner';

/**
 * Trigger seed templates may carry delivery metadata alongside the job
 * request body. notify_session_id is parsed-and-stripped before the body is
 * forwarded to createAndRunKdagJobFromRequest so it never leaks into job inputs
 * or the persisted request_payload. Other delivery metadata that is part of
 * KdagJobRequestBody (e.g. notify_os_banner) flows through normally.
 *
 * Recognized values:
 *   'self' — for evaluators that produce a per-match session id
 *     (e.g. archived_snapshot_count_per_session), take
 *     match.override.session_id and verify the session still exists.
 *   literal — a session id, persisted as-is. Not necessarily UUID-shaped.
 */
type TriggerJobRequestTemplate = KdagJobRequestBody & { notify_session_id?: 'self' | string };

interface TriggerRow {
  id: string;
  name: string;
  condition_type: string;
  condition_config: unknown;
  debounce_seconds: number;
  /** 'kdag_job' (default) fires a job; 'notification' raises an in-app advisory
   *  and never creates a job/run. */
  action_type: 'kdag_job' | 'notification';
  /** NULL for notification triggers. */
  kdag_job_request: TriggerJobRequestTemplate | null;
  /** Current health snapshot so the success path can skip the UPDATE when
   *  the trigger is already healthy with zero errors (keeps write traffic
   *  off the happy path — most ticks are healthy). */
  is_healthy: boolean;
  consecutive_eval_errors: number;
}

/** Truncate evaluator error text to a sane DB-column-sized cap. */
const MAX_EVAL_ERROR_CHARS = 1000;

/**
 * Format an error captured during evaluator dispatch for storage on
 * `kdag.triggers.last_eval_error`. Prefixes the pg error code when the
 * thrown value carries one (e.g. `42P01: column ... does not exist`) so
 * the UI can hint at "this is schema-skew, run db:migrate" vs "this is a
 * transient pool blip" vs "this is bad config in the evaluator." Falls
 * back to plain `err.message` for non-pg errors.
 */
function formatEvalError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  // node-postgres errors carry a `code` field (5-char SQLSTATE). Detect
  // without importing pg's error class so this stays tree-shake-safe.
  const code = (err as { code?: unknown })?.code;
  const codeStr = typeof code === 'string' && code.length > 0 ? `${code}: ` : '';
  const full = `${codeStr}${message}`;
  return full.length > MAX_EVAL_ERROR_CHARS
    ? `${full.slice(0, MAX_EVAL_ERROR_CHARS - 1)}…`
    : full;
}

/**
 * Mark a trigger unhealthy after an evaluator failure. NEVER touches
 * `enabled` — the user's intent stays intact. The worker will keep
 * re-evaluating this trigger on every tick, so recovery is automatic the
 * first time `evaluate()` succeeds.
 */
async function markTriggerUnhealthy(triggerId: string, err: unknown): Promise<void> {
  const message = formatEvalError(err);
  try {
    await query(
      `UPDATE kdag.triggers
          SET is_healthy = false,
              last_eval_error = $2,
              last_eval_error_at = NOW(),
              consecutive_eval_errors = consecutive_eval_errors + 1
        WHERE id = $1`,
      [triggerId, message]
    );
  } catch (writeErr) {
    // If the DB is so sick that we can't even record the unhealthy state,
    // there's nothing useful to do — log and move on. The next tick will
    // retry the predicate and try the write again.
    log.error({ triggerId, err: writeErr instanceof Error ? writeErr.message : String(writeErr) },
      'Failed to record trigger health state');
  }
}

/**
 * Mark a trigger healthy after a successful evaluator run. Idempotent
 * pre-check on `trig.is_healthy && trig.consecutive_eval_errors === 0`
 * keeps the write off the happy path — most ticks are healthy, and we
 * don't want to bump `updated_at` on every tick for every healthy
 * trigger.
 */
async function markTriggerHealthy(trig: TriggerRow): Promise<void> {
  if (trig.is_healthy && trig.consecutive_eval_errors === 0) return;
  try {
    await query(
      `UPDATE kdag.triggers
          SET is_healthy = true,
              last_eval_error = NULL,
              last_eval_error_at = NULL,
              consecutive_eval_errors = 0
        WHERE id = $1`,
      [trig.id]
    );
    log.info({ triggerId: trig.id }, 'Trigger recovered (evaluator succeeded after prior failure)');
  } catch (writeErr) {
    log.error({ triggerId: trig.id, err: writeErr instanceof Error ? writeErr.message : String(writeErr) },
      'Failed to clear trigger health state');
  }
}

/** Floor `now` to the debounce boundary so concurrent ticks converge on one key. */
export function debounceWindowStart(now: Date, debounceSeconds: number): Date {
  const epochSec = Math.floor(now.getTime() / 1000);
  const floored = Math.floor(epochSec / debounceSeconds) * debounceSeconds;
  return new Date(floored * 1000);
}

export async function processTriggers(): Promise<ProcessTriggersResult> {
  const result = { ...EMPTY };
  const now = new Date();

  const triggers = await query<TriggerRow>(
    `SELECT id, name, condition_type, condition_config, debounce_seconds, action_type,
            kdag_job_request, is_healthy, consecutive_eval_errors
       FROM kdag.triggers
      WHERE enabled = true
      ORDER BY created_at ASC`
  );
  result.triggersExamined = triggers.length;

  for (const trig of triggers) {
    const evaluator = getEvaluator(trig.condition_type);
    if (!evaluator) {
      log.error({ triggerId: trig.id, conditionType: trig.condition_type },
        'Unknown condition_type — marking trigger unhealthy');
      await markTriggerUnhealthy(trig.id, new Error(`Unknown condition_type: ${trig.condition_type}`));
      continue;
    }

    let matches;
    try {
      matches = await evaluator.evaluate(trig.condition_config);
    } catch (err) {
      log.error(
        { triggerId: trig.id, err: err instanceof Error ? err.message : String(err) },
        'Evaluator threw — marking trigger unhealthy'
      );
      await markTriggerUnhealthy(trig.id, err);
      continue;
    }

    // Evaluate succeeded — clear any prior unhealthy state so the trigger
    // self-heals without manual intervention. Cheap no-op when the row is
    // already healthy with zero errors (most ticks).
    await markTriggerHealthy(trig);

    result.matchesFound += matches.length;
    const jobWindowStart = debounceWindowStart(now, trig.debounce_seconds);

    for (const match of matches) {
      // Notification (advisory) triggers use a constant window so dedupe is
      // purely on the cycle-identity key; kdag_job triggers use the rolling
      // debounce window.
      const windowStart = trig.action_type === 'notification' ? NOTIFICATION_WINDOW : jobWindowStart;
      const claim = await claimFire(trig.id, match.dedupeKey, windowStart);
      if (!claim) {
        result.firesSkipped += 1;
        continue;
      }
      result.firesClaimed += 1;

      if (trig.action_type === 'notification') {
        await fireNotification(trig, match.dedupeKey, match.notification, claim.id);
        result.firesNotified += 1;
        continue;
      }

      // kdag_job action: the action-shape CHECK guarantees kdag_job_request is
      // non-null here. Merge the trigger's template body with the per-match
      // override, then extract notify_session_id (delivery metadata) so it
      // doesn't leak into the persisted job request payload. Resolve 'self' to
      // the file UUID of the match's session.
      const merged: TriggerJobRequestTemplate = { ...(trig.kdag_job_request ?? {}), ...(match.override ?? {}) };
      const { notify_session_id, ...requestBody } = merged;
      const request: KdagJobRequestBody = requestBody;

      const notifySessionId = await resolveNotifySessionId(
        notify_session_id,
        match.override && typeof match.override === 'object' && 'session_id' in match.override
          ? (match.override.session_id as string | undefined)
          : undefined,
        trig.id,
      );

      try {
        const { jobId, runId } = await createAndRunKdagJobFromRequest(
          request,
          {},
          { kind: 'trigger', id: trig.id },
          { liveSessionId: notifySessionId }
        );
        await query(
          `UPDATE kdag.trigger_fires
              SET status = 'queued', job_id = $2, run_id = $3, resolved_at = NOW()
            WHERE id = $1`,
          [claim.id, jobId, runId]
        );
        result.firesQueued += 1;
        log.info({ triggerId: trig.id, fireId: claim.id, jobId, runId, dedupeKey: match.dedupeKey }, 'Trigger fire created and queued');
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const isKnown = err instanceof KdagJobRequestError;
        // 409 (pool full) / 429 (queue full) happen AFTER the job is created.
        const failedAfterCreate = isKnown && (err.statusCode === 409 || err.statusCode === 429);
        if (failedAfterCreate) {
          // The job WAS created before this error — carry its id into the
          // ledger via err.extra so the orphaned job is reachable from the fire.
          const orphanedJobId = (isKnown && typeof err.extra?.jobId === 'string') ? err.extra.jobId : null;
          await query(
            `UPDATE kdag.trigger_fires SET status = 'failed_to_run', job_id = $2, error = $3, resolved_at = NOW() WHERE id = $1`,
            [claim.id, orphanedJobId, message]
          );
          result.firesFailedToRun += 1;
        } else {
          await query(
            `UPDATE kdag.trigger_fires SET status = 'failed_to_create', error = $2, resolved_at = NOW() WHERE id = $1`,
            [claim.id, message]
          );
          result.firesFailedToCreate += 1;
        }
        log.warn({ triggerId: trig.id, fireId: claim.id, err: message }, 'Trigger fire failed');
      }
    }
  }

  return result;
}

/** Format a token count as a compact "690k" style label for notification copy. */
function formatTokens(n: number): string {
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return String(n);
}

/**
 * Raise the in-app advisory notification for a notification-action trigger and
 * record the fire as 'notified'. No job, no run, no terminal-typed live message
 * (a typed nudge would re-enter the session transcript as a chunk — the
 * junk-summary self-capture loop). In-app bell/toast only; the user runs the
 * summary manually.
 *
 * Notification id is keyed on (trigger, dedupe_key) so the cycle-identity key
 * gives exactly one bell row per session-cycle; the next cycle's new key
 * produces a fresh notification.
 */
async function fireNotification(
  trig: TriggerRow,
  dedupeKey: string,
  payload: ConditionNotification | undefined,
  fireId: string,
): Promise<void> {
  if (!payload) {
    // A notification trigger whose evaluator produced a match without a
    // notification payload is an evaluator bug. Record the fire so the cycle is
    // not retried, but log loudly.
    log.warn({ triggerId: trig.id, fireId }, 'notification trigger match had no notification payload — recording notified without a bell');
    await query(
      `UPDATE kdag.trigger_fires SET status = 'notified', error = $2, resolved_at = NOW() WHERE id = $1`,
      [fireId, 'match had no notification payload'],
    );
    return;
  }

  const who = payload.sessionNickname || payload.sessionName || payload.sessionId.slice(0, 8);
  // A null reading means the stored value predates the latest compaction and
  // would quote a stale pre-compact high. Say nothing about the fill rather than
  // state a number that is already wrong.
  const tokens =
    payload.contextWindowTokens !== null ? formatTokens(payload.contextWindowTokens) : null;
  const fillPhrase = tokens !== null ? ` is at ${tokens}` : ' has grown';

  try {
    raiseNotification({
      // dedupe_key already encodes session + summary + compaction identity, i.e.
      // the cycle. Use it directly so there is exactly one bell row per cycle
      // (matching the one notified fire), and a fresh cycle yields a new row.
      id: `trigger:${trig.id}:${dedupeKey}`,
      kind: 'session.context.advisory',
      severity: 'warning',
      // The cycle is the alert condition. The title carries a live token count,
      // which must never drive the re-notify decision.
      alert_key: `cycle:${dedupeKey}`,
      title: `Session ${who}${fillPhrase} with no fresh summary`,
      body: `Summarize ${who} before /compact — context window crossed ${formatTokens(payload.thresholdTokens)}.`,
      meta: {
        trigger_id: trig.id,
        session_id: payload.sessionId,
        session_nickname: payload.sessionNickname,
        context_window_tokens: payload.contextWindowTokens,
        threshold_tokens: payload.thresholdTokens,
      },
    });
  } catch (err) {
    // A bell failure must not strand the cycle as 'claimed' forever — record the
    // fire as notified-with-error so the cycle is considered handled. The next
    // cycle (new dedupe_key) gets a fresh attempt.
    log.warn({ triggerId: trig.id, fireId, err: err instanceof Error ? err.message : String(err) },
      'raiseNotification threw for advisory trigger — recording notified anyway');
  }

  // Server-side native OS banner — independent of any browser tab. macOS-only,
  // best-effort, gated by notifications.desktop.os_banner. The notifier service
  // prefers terminal-notifier for a clean title/body, with iTerm OSC as fallback.
  try {
    const osBannerEnabled = await getBooleanSetting(OS_BANNER_TOGGLE_KEY, true);
    if (osBannerEnabled) {
      await postOsBanner({
        sessionId: payload.sessionId,
        title: 'khef',
        subtitle: `Session ${who}${fillPhrase}`,
        body: `No fresh summary — summarize before /compact.`,
      });
    }
  } catch (err) {
    log.warn({ triggerId: trig.id, fireId, err: err instanceof Error ? err.message : String(err) },
      'OS banner failed for advisory trigger — continuing');
  }

  await query(
    `UPDATE kdag.trigger_fires SET status = 'notified', resolved_at = NOW() WHERE id = $1`,
    [fireId],
  );
  log.info({ triggerId: trig.id, fireId, sessionId: payload.sessionId, tokens }, 'Advisory notification raised');
}

async function claimFire(triggerId: string, dedupeKey: string, windowStart: Date): Promise<{ id: string } | null> {
  const row = await querySingle<{ id: string }>(
    `INSERT INTO kdag.trigger_fires (trigger_id, dedupe_key, debounce_window_start, status)
     VALUES ($1, $2, $3, 'claimed')
     ON CONFLICT (trigger_id, dedupe_key, debounce_window_start) DO NOTHING
     RETURNING id`,
    [triggerId, dedupeKey, windowStart]
  );
  return row ?? null;
}


/**
 * Resolve a trigger seed's notify_session_id into the session id that
 * kdag.jobs.notify_session_id stores and the live-message service
 * addresses by.
 *
 *   'self' — take the match override's session_id and confirm the row still
 *     exists. Return null and warn if it is gone, or if the override carried
 *     no session_id (evaluator misuse).
 *   literal — a session id, returned as-is. Session ids are not all
 *     UUID-shaped, so no shape check is applied.
 *   undefined / null — no target. Return null.
 *
 * Never throws — caller-side resolution failure becomes a NULL persist and a
 * warn log. The live message just doesn't fire.
 */
async function resolveNotifySessionId(
  raw: 'self' | string | undefined,
  matchSessionId: string | undefined,
  triggerId: string,
): Promise<string | null> {
  if (!raw) return null;

  if (raw === 'self') {
    if (!matchSessionId) {
      log.warn(
        { triggerId },
        "notify_session_id: 'self' but evaluator match did not include a session_id override — skipping live message",
      );
      return null;
    }
    // The evaluator override is already the session id, so this is an existence
    // check — the session may have been deleted between fire and resolve.
    const row = await querySingle<{ id: string }>(
      'SELECT id FROM sessions WHERE id = $1',
      [matchSessionId],
    );
    if (!row) {
      log.warn(
        { triggerId, dbSessionId: matchSessionId },
        "notify_session_id: 'self' resolution failed — sessions row missing (deleted between trigger fire and resolve)",
      );
      return null;
    }
    return row.id;
  }

  // A literal session id. Session ids are not all UUID-shaped — subagent
  // transcripts use an `agent-<hex>` form — so this must not gate on uuid shape;
  // it previously did, and silently dropped the live message for those targets.
  return raw;
}
