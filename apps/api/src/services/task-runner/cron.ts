/**
 * Thin wrapper around the cron-parser package. The rest of the task runner
 * touches cron logic exclusively through this module so swapping out the
 * library later is a single-file change.
 *
 * Pinned to cron-parser ^5.5.0 (API: CronExpressionParser.parse(expr, opts)
 * returning a CronExpression iterator with .next() -> CronDate).
 */

import { CronExpressionParser } from 'cron-parser';

export interface CronValidationResult {
  ok: boolean;
  error?: string;
}

export type MisfirePolicy = 'skip' | 'fire_once' | 'catch_up';

/** Fixed elapsed-time cadence; unlike cron, it does not reset at the hour. */
function intervalMs(expression: string): number | null {
  const match = /^@every ([1-9]\d*)m$/.exec(expression.trim());
  if (!match) return null;
  const minutes = Number(match[1]);
  if (!Number.isSafeInteger(minutes) || minutes > 525_600) return null;
  return minutes * 60_000;
}

/**
 * Validate a 5-field cron expression in the given timezone. Returns
 * `{ ok: true }` on success or `{ ok: false, error }` on a parser error.
 * Never throws.
 */
export function validateCron(expression: string, timezone = 'UTC'): CronValidationResult {
  if (expression.trim().startsWith('@every')) {
    return intervalMs(expression)
      ? { ok: true }
      : { ok: false, error: "Interval must be '@every Nm' with N from 1 to 525600" };
  }
  try {
    CronExpressionParser.parse(expression, { tz: timezone });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Compute the next scheduled instant strictly after `from` for the given
 * cron expression and timezone. Throws if the expression is invalid.
 */
export function computeNext(expression: string, timezone: string, from: Date): Date {
  const interval = intervalMs(expression);
  if (interval) return new Date(from.getTime() + interval);
  const it = CronExpressionParser.parse(expression, { tz: timezone, currentDate: from });
  return it.next().toDate();
}

/** Advance a due interval from its existing cadence, skipping missed slots. */
export function computeNextAfterDue(expression: string, timezone: string, nextRunAt: Date, now: Date): Date {
  const interval = intervalMs(expression);
  if (!interval) return computeNext(expression, timezone, now);
  const slots = Math.floor((now.getTime() - nextRunAt.getTime()) / interval) + 1;
  return new Date(nextRunAt.getTime() + Math.max(1, slots) * interval);
}

/**
 * Compute every cron occurrence strictly greater than `anchor` and less than
 * or equal to `now`. Used by the schedule runner to figure out which missed
 * occurrences (if any) should fire on the current tick.
 *
 * Capped at `cap` results to bound work after long downtime.
 */
export function computeOccurrencesBetween(
  expression: string,
  timezone: string,
  anchor: Date,
  now: Date,
  cap: number,
): Date[] {
  if (cap <= 0) return [];
  const interval = intervalMs(expression);
  if (interval) {
    const occurrences: Date[] = [];
    for (let time = anchor.getTime() + interval; time <= now.getTime() && occurrences.length < cap; time += interval) {
      occurrences.push(new Date(time));
    }
    return occurrences;
  }
  const occurrences: Date[] = [];
  const it = CronExpressionParser.parse(expression, { tz: timezone, currentDate: anchor });
  while (occurrences.length < cap) {
    let next: Date;
    try {
      next = it.next().toDate();
    } catch {
      // Iterator exhausted (e.g., bounded range expressions). Stop.
      break;
    }
    if (next.getTime() > now.getTime()) break;
    occurrences.push(next);
  }
  return occurrences;
}

/**
 * Resolve which occurrences should fire on this tick, given the schedule's
 * misfire policy and the timestamp of the last resolved fire (or row
 * creation if none yet).
 *
 * Returns the list of `occurrence_at` timestamps the runner should claim,
 * in chronological order. The runner inserts each one as a ledger row and
 * skips on UNIQUE conflict so concurrent ticks converge.
 *
 *  - skip: drop all missed; only fire if a single occurrence is due (now
 *    within one interval of next_run_at).
 *  - fire_once: collapse any number of missed occurrences into ONE fire,
 *    keyed on the most recent missed occurrence (which equals next_run_at
 *    for the row). Never wall-clock NOW — that would break the
 *    UNIQUE(schedule_id, occurrence_at) dedupe across concurrent ticks.
 *  - catch_up: every cron occurrence between anchor and now, capped at
 *    catch_up_max. Excess occurrences are dropped silently.
 *
 * `nextRunAt` is the schedule's persisted `next_run_at` value (the most
 * recent missed instant). `anchor` is the previous resolved occurrence (or
 * row creation time when no fires exist yet) and is only used in catch_up
 * mode to enumerate the missed window.
 */
export function computeDueOccurrences(args: {
  expression: string;
  timezone: string;
  nextRunAt: Date;
  anchor: Date;
  now: Date;
  misfirePolicy: MisfirePolicy;
  catchUpMax: number;
}): Date[] {
  const { expression, timezone, nextRunAt, anchor, now, misfirePolicy, catchUpMax } = args;

  if (nextRunAt.getTime() > now.getTime()) return [];

  switch (misfirePolicy) {
    case 'skip': {
      // If we are more than one cron interval past next_run_at, treat as a misfire.
      const followingAfterNextRunAt = computeNext(expression, timezone, nextRunAt);
      const intervalMs = followingAfterNextRunAt.getTime() - nextRunAt.getTime();
      if (now.getTime() - nextRunAt.getTime() > intervalMs) {
        return [];
      }
      return [nextRunAt];
    }
    case 'fire_once': {
      // Collapse any number of missed occurrences into a single fire keyed
      // on the persisted next_run_at (deterministic across concurrent ticks).
      return [nextRunAt];
    }
    case 'catch_up': {
      // Enumerate every occurrence in (anchor, now]. anchor is exclusive,
      // now is inclusive. Cap to catchUpMax.
      return computeOccurrencesBetween(expression, timezone, anchor, now, catchUpMax);
    }
    default:
      return [];
  }
}
