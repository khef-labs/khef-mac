/**
 * Condition evaluator registry. Maps a trigger's condition_type to its
 * evaluator.
 *
 * The session_token_count (auto-summarize v1) evaluator was removed — its
 * window/watermark re-arm model never worked reliably. session_context_threshold
 * (v2) replaces it with an advisory-only level gate that raises a notification
 * rather than creating a job; see plan 019ed7b1.
 */

import type { ConditionEvaluator, TriggerActionType } from './types';
import { archivedSnapshotCountPerSessionEvaluator } from './archived-snapshot-count-per-session';
import { sessionContextThresholdEvaluator } from './session-context-threshold';

const REGISTRY = new Map<string, ConditionEvaluator>(
  [
    archivedSnapshotCountPerSessionEvaluator,
    sessionContextThresholdEvaluator,
  ].map(e => [e.type, e])
);

export function getEvaluator(type: string): ConditionEvaluator | undefined {
  return REGISTRY.get(type);
}

/**
 * Action types an evaluator's matches support. Defaults to ['kdag_job'] when the
 * evaluator doesn't declare `allowedActionTypes` (pre-Phase-1 behavior). Returns
 * an empty array for an unknown evaluator type so callers reject up front.
 */
export function allowedActionTypesFor(type: string): TriggerActionType[] {
  const evaluator = REGISTRY.get(type);
  if (!evaluator) return [];
  return evaluator.allowedActionTypes ?? ['kdag_job'];
}

export function listEvaluators(): ConditionEvaluator[] {
  return [...REGISTRY.values()];
}

export function isKnownConditionType(type: string): boolean {
  return REGISTRY.has(type);
}

export type { ConditionEvaluator, ConditionMatch, TriggerActionType } from './types';
