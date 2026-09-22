/**
 * Condition evaluator contract for trigger processing.
 *
 * An evaluator inspects the system on each tick and returns zero or more
 * matches. Each match carries a dedupe_key (defines the debounce identity for
 * the trigger_fires uniqueness constraint) and an optional per-match override
 * that is top-level merged into the trigger's kdag_job_request template.
 */

import type { KdagJobRequestBody } from '../job-request';

/**
 * Notification payload for an advisory (action_type='notification') match. The
 * evaluator hands processTriggers everything it needs to build the in-app bell
 * notification — no job is created. Only consumed when the trigger's action_type
 * is 'notification'; kdag_job triggers ignore it.
 */
export interface ConditionNotification {
  sessionId: string;
  sessionNickname: string | null;
  sessionName: string | null;
  /** Live context fill, or null when the stored reading predates the latest
   *  compaction and would quote a stale pre-compact high. Consumers must omit
   *  the figure rather than substitute 0. */
  contextWindowTokens: number | null;
  thresholdTokens: number;
}

export interface ConditionMatch {
  /** Debounce identity, e.g. "session:<uuid>". Combined with the trigger id
   *  and the debounce window to key kdag.trigger_fires uniqueness. */
  dedupeKey: string;
  /** Per-match override, top-level merged into the trigger's request template.
   *  Only meaningful for action_type='kdag_job' triggers. */
  override?: Partial<KdagJobRequestBody>;
  /** Advisory payload for action_type='notification' triggers. */
  notification?: ConditionNotification;
}

export type TriggerActionType = 'kdag_job' | 'notification';

export interface ConditionEvaluator {
  /** Stable type key stored in kdag.triggers.condition_type. */
  type: string;
  /** Human-readable description for the trigger UI / docs. */
  description: string;
  /**
   * Which trigger action_types this evaluator's matches support. An evaluator
   * that emits `notification` payloads must list 'notification'; one that emits
   * a job `override` lists 'kdag_job'. The trigger create/update API and the
   * seed parser reject an action_type not in this set, so a notification action
   * can never be paired with an evaluator whose matches carry no notification
   * payload (which would record a 'notified' fire with no bell).
   *
   * Defaults to ['kdag_job'] when omitted (the pre-Phase-1 behavior — every
   * existing evaluator fires a job).
   */
  allowedActionTypes?: TriggerActionType[];
  /**
   * Validate a condition_config payload at trigger create/update time. Return
   * null if valid; a short reason string if not. Routes surface the reason as
   * a 400 so a bad config fails loudly instead of silently producing zero
   * matches on every tick. Optional — evaluators that accept any shape can
   * omit this.
   */
  validateConfig?(config: unknown): string | null;
  /**
   * Evaluate the condition and return matches. Reads via the shared db/client
   * query helpers (no PoolClient is threaded through — evaluators run read-only
   * SELECTs and never participate in the caller's transaction).
   */
  evaluate(config: unknown): Promise<ConditionMatch[]>;
}
