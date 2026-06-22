/**
 * Schedule processing. Each tick:
 *   1. SELECT enabled schedules whose next_run_at <= NOW
 *   2. For each schedule, compute the list of occurrences this tick should
 *      fire (per misfire_policy + catch_up_max) using cron.ts
 *   3. For each occurrence, INSERT a 'claimed' ledger row keyed on
 *      (schedule_id, occurrence_at). UNIQUE conflict means another tick
 *      already grabbed this occurrence — skip.
 *   4. Call createAndRunKdagJobFromRequest with the schedule's stored
 *      kdag_job_request. On success, UPDATE the ledger row to 'queued' with
 *      both job_id and run_id. On create failure, 'failed_to_create'. On
 *      run-start failure with a created job, 'failed_to_run' with job_id.
 *   5. Advance the schedule's next_run_at UNCONDITIONALLY (failed fires do
 *      not block future occurrences — they are visible in the ledger).
 *
 * Rows are processed sequentially within a tick to avoid intra-process races.
 * The UNIQUE constraint protects against cross-tick races.
 */

import { query, querySingle } from '../../db/client';
import { logger } from '../../lib/logger';
import { computeDueOccurrences, computeNext, MisfirePolicy } from './cron';
import {
  createAndRunKdagJobFromRequest,
  KdagJobRequestBody,
  KdagJobRequestError,
} from './job-request';

const log = logger.child({ component: 'task-runner-schedules' });

/**
 * Schedule seeds may carry a notify_session_id alongside the job request body
 * for live-message delivery on completion. Schedules have no per-fire context
 * (no per-match session), so 'self' is meaningless here — only a literal file
 * UUID is accepted. Parsed and stripped before forwarding.
 */
type ScheduleJobRequestTemplate = KdagJobRequestBody & { notify_session_id?: string };

interface ScheduleRow {
  id: string;
  cron_expression: string;
  timezone: string;
  kdag_job_request: ScheduleJobRequestTemplate;
  next_run_at: Date;
  misfire_policy: MisfirePolicy;
  catch_up_max: number;
  created_at: Date;
}

export interface ProcessSchedulesResult {
  schedulesExamined: number;
  occurrencesAttempted: number;
  occurrencesClaimed: number;
  occurrencesSkipped: number;
  firesQueued: number;
  firesFailedToCreate: number;
  firesFailedToRun: number;
}

const EMPTY: ProcessSchedulesResult = {
  schedulesExamined: 0,
  occurrencesAttempted: 0,
  occurrencesClaimed: 0,
  occurrencesSkipped: 0,
  firesQueued: 0,
  firesFailedToCreate: 0,
  firesFailedToRun: 0,
};

export async function processSchedules(): Promise<ProcessSchedulesResult> {
  const result = { ...EMPTY };
  const now = new Date();

  const due = await query<ScheduleRow>(
    `SELECT id, cron_expression, timezone, kdag_job_request, next_run_at,
            misfire_policy, catch_up_max, created_at
       FROM kdag.schedules
      WHERE enabled = true
        AND next_run_at <= NOW()
      ORDER BY next_run_at ASC`
  );

  result.schedulesExamined = due.length;

  for (const row of due) {
    let anchor: Date = row.created_at;
    const lastFire = await querySingle<{ occurrence_at: Date }>(
      `SELECT occurrence_at FROM kdag.schedule_fires
        WHERE schedule_id = $1
        ORDER BY occurrence_at DESC
        LIMIT 1`,
      [row.id]
    );
    if (lastFire) anchor = lastFire.occurrence_at;

    let occurrences: Date[] = [];
    try {
      occurrences = computeDueOccurrences({
        expression: row.cron_expression,
        timezone: row.timezone,
        nextRunAt: row.next_run_at,
        anchor,
        now,
        misfirePolicy: row.misfire_policy,
        catchUpMax: row.catch_up_max,
      });
    } catch (err) {
      log.error(
        { scheduleId: row.id, err: err instanceof Error ? err.message : String(err) },
        'Failed to compute occurrences — disabling schedule'
      );
      await query(`UPDATE kdag.schedules SET enabled = false WHERE id = $1`, [row.id]);
      continue;
    }

    for (const occurrence of occurrences) {
      result.occurrencesAttempted += 1;

      const claim = await claimFire(row.id, occurrence);
      if (!claim) {
        result.occurrencesSkipped += 1;
        continue;
      }
      result.occurrencesClaimed += 1;

      // Extract notify_session_id (delivery metadata, file UUID only — no
      // 'self' here because schedules have no per-fire session context) so it
      // doesn't leak into the persisted job request payload.
      const { notify_session_id, ...requestBody } = row.kdag_job_request;
      const request: KdagJobRequestBody = requestBody;
      const notifyLiveSessionId =
        notify_session_id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(notify_session_id)
          ? notify_session_id
          : null;
      if (notify_session_id && !notifyLiveSessionId) {
        log.warn(
          { scheduleId: row.id, notify_session_id },
          'schedule notify_session_id is not a valid UUID — skipping live message',
        );
      }

      try {
        const { jobId, runId } = await createAndRunKdagJobFromRequest(
          request,
          {},
          { kind: 'schedule', id: row.id },
          { liveSessionId: notifyLiveSessionId }
        );
        await query(
          `UPDATE kdag.schedule_fires
              SET status = 'queued', job_id = $2, run_id = $3, resolved_at = NOW()
            WHERE id = $1`,
          [claim.id, jobId, runId]
        );
        result.firesQueued += 1;
        log.info({ scheduleId: row.id, fireId: claim.id, jobId, runId }, 'Schedule fire created and queued');
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const isKnown = err instanceof KdagJobRequestError;
        // The KdagJobRequestError thrown by createAndRunKdagJobFromRequest can
        // be either a create-time failure (raised inside createKdagJobFromRequest
        // before any kdag.jobs INSERT lands) OR a queue-capacity / pool failure
        // raised after the create succeeded. Distinguish by status code:
        // 409 (pool full) / 429 (queue full) both happen AFTER the job is created.
        const failedAfterCreate = isKnown && (err.statusCode === 409 || err.statusCode === 429);
        if (failedAfterCreate) {
          // The job WAS created before this error — carry its id into the
          // ledger via err.extra so the orphaned job is reachable from the fire.
          const orphanedJobId = (isKnown && typeof err.extra?.jobId === 'string') ? err.extra.jobId : null;
          await query(
            `UPDATE kdag.schedule_fires
                SET status = 'failed_to_run', job_id = $2, error = $3, resolved_at = NOW()
              WHERE id = $1`,
            [claim.id, orphanedJobId, message]
          );
          result.firesFailedToRun += 1;
        } else {
          await query(
            `UPDATE kdag.schedule_fires
                SET status = 'failed_to_create', error = $2, resolved_at = NOW()
              WHERE id = $1`,
            [claim.id, message]
          );
          result.firesFailedToCreate += 1;
        }
        log.warn({ scheduleId: row.id, fireId: claim.id, err: message }, 'Schedule fire failed');
      }
    }

    // Advance next_run_at unconditionally. Failed fires are visible in the
    // ledger; they do not block future occurrences.
    try {
      const newNext = computeNext(row.cron_expression, row.timezone, now);
      await query(`UPDATE kdag.schedules SET next_run_at = $2 WHERE id = $1`, [row.id, newNext]);
    } catch (err) {
      log.error(
        { scheduleId: row.id, err: err instanceof Error ? err.message : String(err) },
        'Failed to advance next_run_at — disabling schedule'
      );
      await query(`UPDATE kdag.schedules SET enabled = false WHERE id = $1`, [row.id]);
    }
  }

  return result;
}

async function claimFire(scheduleId: string, occurrenceAt: Date): Promise<{ id: string } | null> {
  // INSERT ... ON CONFLICT DO NOTHING ... RETURNING id only returns the row
  // when the insert actually happened. When another tick already claimed
  // this occurrence, the RETURNING comes back empty and we skip.
  const row = await querySingle<{ id: string }>(
    `INSERT INTO kdag.schedule_fires (schedule_id, occurrence_at, status)
     VALUES ($1, $2, 'claimed')
     ON CONFLICT (schedule_id, occurrence_at) DO NOTHING
     RETURNING id`,
    [scheduleId, occurrenceAt]
  );
  return row ?? null;
}
