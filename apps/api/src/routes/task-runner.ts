/**
 * Task runner REST routes (Phase A — schedules only).
 *
 * Prefix: /api/task-runner
 *
 *   GET    /schedules                  list (paginated)
 *   POST   /schedules                  create
 *   GET    /schedules/:id              get (includes recent fires)
 *   PATCH  /schedules/:id              update (cron / kdag_job_request / etc)
 *   DELETE /schedules/:id              delete (cascades schedule_fires)
 *   POST   /schedules/:id/run-now      fire immediately, do not advance next_run_at
 *   GET    /stuck-claims               long-stuck claim rows
 *   GET    /status                     runner liveness + last tick
 */

import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { query, querySingle } from '../db/client';
import { logger } from '../lib/logger';
import {
  resolveDefinitionId,
  createAndRunKdagJobFromRequest,
  KdagJobRequestBody,
  KdagJobRequestError,
} from '../services/task-runner/job-request';
import { validateCron, computeNext, MisfirePolicy } from '../services/task-runner/cron';
import { getTaskRunnerStatus } from '../services/task-runner';
import { processSchedules } from '../services/task-runner/schedules';
import { getEvaluator, isKnownConditionType, listEvaluators, allowedActionTypesFor } from '../services/task-runner/conditions';

const log = logger.child({ component: 'task-runner-routes' });

interface ScheduleRow {
  id: string;
  name: string;
  description: string | null;
  enabled: boolean;
  cron_expression: string;
  timezone: string;
  job_definition_id: string;
  kdag_job_request: KdagJobRequestBody;
  next_run_at: Date;
  misfire_policy: MisfirePolicy;
  catch_up_max: number;
  created_by_session_id: string | null;
  created_at: Date;
  updated_at: Date;
}

interface LastFireCols {
  last_fire_status: string | null;
  last_fire_occurrence_at: Date | null;
  last_fire_job_id: string | null;
}

interface CreateScheduleBody {
  name: string;
  description?: string;
  enabled?: boolean;
  cron_expression: string;
  timezone?: string;
  kdag_job_request: KdagJobRequestBody;
  misfire_policy?: MisfirePolicy;
  catch_up_max?: number;
  created_by_session_id?: string;
}

interface UpdateScheduleBody {
  name?: string;
  description?: string | null;
  enabled?: boolean;
  cron_expression?: string;
  timezone?: string;
  kdag_job_request?: KdagJobRequestBody;
  misfire_policy?: MisfirePolicy;
  catch_up_max?: number;
}

interface ListScheduleQuery {
  limit?: string;
  offset?: string;
  enabled?: string;
}

const VALID_MISFIRE: ReadonlySet<MisfirePolicy> = new Set(['skip', 'fire_once', 'catch_up']);

function isValidMisfire(v: string | undefined): v is MisfirePolicy {
  return typeof v === 'string' && VALID_MISFIRE.has(v as MisfirePolicy);
}

interface LastFire {
  status: string;
  occurrence_at: string;
  job_id: string | null;
}

function formatSchedule(row: ScheduleRow & Partial<LastFireCols>, fires?: FireRow[]) {
  const lastFire: LastFire | null =
    row.last_fire_status && row.last_fire_occurrence_at
      ? {
          status: row.last_fire_status,
          occurrence_at: row.last_fire_occurrence_at.toISOString(),
          job_id: row.last_fire_job_id ?? null,
        }
      : null;
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    enabled: row.enabled,
    cron_expression: row.cron_expression,
    timezone: row.timezone,
    job_definition_id: row.job_definition_id,
    kdag_job_request: row.kdag_job_request,
    next_run_at: row.next_run_at.toISOString(),
    misfire_policy: row.misfire_policy,
    catch_up_max: row.catch_up_max,
    created_by_session_id: row.created_by_session_id,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
    last_fire: lastFire,
    ...(fires ? { recent_fires: fires.map(formatFire) } : {}),
  };
}

interface FireRow {
  id: string;
  schedule_id: string;
  occurrence_at: Date;
  status: string;
  job_id: string | null;
  run_id: string | null;
  error: string | null;
  claimed_at: Date;
  resolved_at: Date | null;
}

function formatFire(row: FireRow) {
  return {
    id: row.id,
    schedule_id: row.schedule_id,
    occurrence_at: row.occurrence_at.toISOString(),
    status: row.status,
    job_id: row.job_id,
    run_id: row.run_id,
    error: row.error,
    claimed_at: row.claimed_at.toISOString(),
    resolved_at: row.resolved_at?.toISOString() ?? null,
  };
}

// ── Triggers ──

interface TriggerRow {
  id: string;
  name: string;
  description: string | null;
  enabled: boolean;
  condition_type: string;
  condition_config: unknown;
  debounce_seconds: number;
  /** 'kdag_job' (default) or 'notification' (advisory; no job). */
  action_type: 'kdag_job' | 'notification';
  /** NULL for notification triggers. */
  job_definition_id: string | null;
  /** NULL for notification triggers. */
  kdag_job_request: KdagJobRequestBody | null;
  notify_on_completion: boolean;
  created_by_session_id: string | null;
  created_at: Date;
  updated_at: Date;
  /** Worker-owned health state (plan 019ea8cb). `enabled` is user intent;
   *  `is_healthy` tracks the last evaluator run's outcome. The "should this
   *  fire" check is enabled alone; is_healthy gates UI/observability so the
   *  user can see "the trigger I enabled is currently broken because X"
   *  without losing their intent on every transient pg/code-skew error. */
  is_healthy: boolean;
  last_eval_error: string | null;
  last_eval_error_at: Date | null;
  consecutive_eval_errors: number;
}

interface TriggerLastFireCols {
  last_fire_status: string | null;
  last_fire_window_start: Date | null;
  last_fire_job_id: string | null;
}

interface CreateTriggerBody {
  name: string;
  description?: string;
  enabled?: boolean;
  condition_type: string;
  condition_config?: Record<string, unknown>;
  debounce_seconds?: number;
  /** Defaults to 'kdag_job'. 'notification' triggers omit kdag_job_request. */
  action_type?: 'kdag_job' | 'notification';
  kdag_job_request?: KdagJobRequestBody;
  notify_on_completion?: boolean;
  created_by_session_id?: string;
}

interface UpdateTriggerBody {
  name?: string;
  description?: string | null;
  enabled?: boolean;
  condition_type?: string;
  condition_config?: Record<string, unknown>;
  debounce_seconds?: number;
  action_type?: 'kdag_job' | 'notification';
  kdag_job_request?: KdagJobRequestBody;
  notify_on_completion?: boolean;
}

interface TriggerFireRow {
  id: string;
  trigger_id: string;
  dedupe_key: string;
  debounce_window_start: Date;
  status: string;
  job_id: string | null;
  run_id: string | null;
  error: string | null;
  claimed_at: Date;
  resolved_at: Date | null;
}

function formatTriggerFire(row: TriggerFireRow) {
  return {
    id: row.id,
    trigger_id: row.trigger_id,
    dedupe_key: row.dedupe_key,
    debounce_window_start: row.debounce_window_start.toISOString(),
    status: row.status,
    job_id: row.job_id,
    run_id: row.run_id,
    error: row.error,
    claimed_at: row.claimed_at.toISOString(),
    resolved_at: row.resolved_at?.toISOString() ?? null,
  };
}

function formatTrigger(row: TriggerRow & Partial<TriggerLastFireCols>, fires?: TriggerFireRow[]) {
  const lastFire =
    row.last_fire_status && row.last_fire_window_start
      ? {
          status: row.last_fire_status,
          debounce_window_start: row.last_fire_window_start.toISOString(),
          job_id: row.last_fire_job_id ?? null,
        }
      : null;
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    enabled: row.enabled,
    condition_type: row.condition_type,
    condition_config: row.condition_config,
    debounce_seconds: row.debounce_seconds,
    action_type: row.action_type,
    job_definition_id: row.job_definition_id,
    kdag_job_request: row.kdag_job_request,
    notify_on_completion: row.notify_on_completion,
    created_by_session_id: row.created_by_session_id,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
    // Plan 019ea8cb: worker-owned health state, surfaced so the UI can
    // render an "Enabled · unhealthy" badge and tooltip when an enabled
    // trigger is currently failing its evaluator. None of these are
    // user-writable through the PATCH route — they self-clear when the
    // user PATCHes condition_type / condition_config (i.e. fixes the
    // broken thing).
    is_healthy: row.is_healthy,
    last_eval_error: row.last_eval_error,
    last_eval_error_at: row.last_eval_error_at ? row.last_eval_error_at.toISOString() : null,
    consecutive_eval_errors: row.consecutive_eval_errors,
    last_fire: lastFire,
    ...(fires ? { recent_fires: fires.map(formatTriggerFire) } : {}),
  };
}

export default async function taskRunnerRoutes(fastify: FastifyInstance) {
  fastify.get('/schedules', async (
    request: FastifyRequest<{ Querystring: ListScheduleQuery }>,
    reply: FastifyReply
  ) => {
    const limit = Math.min(parseInt(request.query.limit ?? '50', 10) || 50, 200);
    const offset = parseInt(request.query.offset ?? '0', 10) || 0;
    const enabledFilter = request.query.enabled;

    const conditions: string[] = [];
    const params: unknown[] = [];
    if (enabledFilter === 'true' || enabledFilter === 'false') {
      params.push(enabledFilter === 'true');
      conditions.push(`s.enabled = $${params.length}`);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const totalRow = await querySingle<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM kdag.schedules s ${where}`,
      params
    );
    params.push(limit);
    params.push(offset);
    // LATERAL join the newest fire per schedule so list rows carry an accurate
    // last-fire badge without a per-row detail fetch.
    const rows = await query<ScheduleRow & LastFireCols>(
      `SELECT s.*,
              lf.status        AS last_fire_status,
              lf.occurrence_at AS last_fire_occurrence_at,
              lf.job_id        AS last_fire_job_id
         FROM kdag.schedules s
         LEFT JOIN LATERAL (
           SELECT status, occurrence_at, job_id
             FROM kdag.schedule_fires
            WHERE schedule_id = s.id
            ORDER BY occurrence_at DESC
            LIMIT 1
         ) lf ON true
         ${where}
        ORDER BY s.created_at DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    return reply.send({
      schedules: rows.map(r => formatSchedule(r)),
      pagination: {
        total_count: parseInt(totalRow?.count ?? '0', 10),
        limit,
        offset,
        has_more: offset + limit < parseInt(totalRow?.count ?? '0', 10),
      },
    });
  });

  fastify.post('/schedules', async (
    request: FastifyRequest<{ Body: CreateScheduleBody }>,
    reply: FastifyReply
  ) => {
    const body = request.body;
    if (!body?.name || !body.cron_expression || !body.kdag_job_request) {
      return reply.status(400).send({ error: 'name, cron_expression, and kdag_job_request are required' });
    }

    const tz = body.timezone || 'UTC';
    const cronCheck = validateCron(body.cron_expression, tz);
    if (!cronCheck.ok) {
      return reply.status(400).send({ error: `Invalid cron expression: ${cronCheck.error}` });
    }

    const misfire = body.misfire_policy ?? 'fire_once';
    if (!isValidMisfire(misfire)) {
      return reply.status(400).send({ error: `Invalid misfire_policy: ${misfire}` });
    }

    const catchUpMax = body.catch_up_max ?? 50;
    if (!Number.isInteger(catchUpMax) || catchUpMax <= 0) {
      return reply.status(400).send({ error: 'catch_up_max must be a positive integer' });
    }

    let definitionId: string | null;
    try {
      definitionId = await resolveDefinitionId(body.kdag_job_request);
    } catch (err) {
      if (err instanceof KdagJobRequestError) {
        return reply.status(err.statusCode).send({ error: err.message });
      }
      throw err;
    }
    if (!definitionId) {
      return reply.status(400).send({
        error: 'kdag_job_request must resolve to a job_definitions row (job_type=session_summary with a mode, or an explicit definition_key)',
      });
    }

    const nextRunAt = computeNext(body.cron_expression, tz, new Date());

    const row = await querySingle<ScheduleRow>(
      `INSERT INTO kdag.schedules
         (name, description, enabled, cron_expression, timezone, job_definition_id,
          kdag_job_request, next_run_at, misfire_policy, catch_up_max, created_by_session_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING *`,
      [
        body.name,
        body.description ?? null,
        body.enabled !== false,
        body.cron_expression,
        tz,
        definitionId,
        body.kdag_job_request,
        nextRunAt,
        misfire,
        catchUpMax,
        body.created_by_session_id ?? null,
      ]
    );

    log.info({ scheduleId: row!.id, name: body.name }, 'Schedule created');
    return reply.status(201).send({ schedule: formatSchedule(row!) });
  });

  fastify.get('/schedules/:id', async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply
  ) => {
    const { id } = request.params;
    const row = await querySingle<ScheduleRow>(`SELECT * FROM kdag.schedules WHERE id = $1`, [id]);
    if (!row) return reply.status(404).send({ error: 'Schedule not found' });
    const fires = await query<FireRow>(
      `SELECT id, schedule_id, occurrence_at, status, job_id, run_id, error, claimed_at, resolved_at
         FROM kdag.schedule_fires
        WHERE schedule_id = $1
        ORDER BY occurrence_at DESC
        LIMIT 5`,
      [id]
    );
    return reply.send({ schedule: formatSchedule(row, fires) });
  });

  fastify.patch('/schedules/:id', async (
    request: FastifyRequest<{ Params: { id: string }; Body: UpdateScheduleBody }>,
    reply: FastifyReply
  ) => {
    const { id } = request.params;
    const body = request.body || {};

    const existing = await querySingle<ScheduleRow>(`SELECT * FROM kdag.schedules WHERE id = $1`, [id]);
    if (!existing) return reply.status(404).send({ error: 'Schedule not found' });

    const updates: string[] = [];
    const params: unknown[] = [];
    const set = (col: string, val: unknown) => {
      params.push(val);
      updates.push(`${col} = $${params.length}`);
    };

    if (body.name !== undefined) set('name', body.name);
    if (body.description !== undefined) set('description', body.description);
    if (body.enabled !== undefined) set('enabled', body.enabled);

    const finalCron = body.cron_expression ?? existing.cron_expression;
    const finalTz = body.timezone ?? existing.timezone;
    const activatingPing = body.enabled === true && !existing.enabled &&
      (body.kdag_job_request ?? existing.kdag_job_request).definition_key === 'ping-active-sessions';
    if (body.cron_expression !== undefined || body.timezone !== undefined) {
      const cronCheck = validateCron(finalCron, finalTz);
      if (!cronCheck.ok) {
        return reply.status(400).send({ error: `Invalid cron expression: ${cronCheck.error}` });
      }
      if (body.cron_expression !== undefined) set('cron_expression', body.cron_expression);
      if (body.timezone !== undefined) set('timezone', body.timezone);
      // Recompute next_run_at from now whenever cron/timezone changes.
      if (!activatingPing) set('next_run_at', computeNext(finalCron, finalTz, new Date()));
    }
    // Start this cadence on enable rather than waiting for its old slot.
    // The job itself applies the per-session first-message and evening gates.
    if (activatingPing) set('next_run_at', new Date());

    if (body.kdag_job_request !== undefined) {
      let definitionId: string | null;
      try {
        definitionId = await resolveDefinitionId(body.kdag_job_request);
      } catch (err) {
        if (err instanceof KdagJobRequestError) {
          return reply.status(err.statusCode).send({ error: err.message });
        }
        throw err;
      }
      if (!definitionId) {
        return reply.status(400).send({
          error: 'kdag_job_request must resolve to a job_definitions row',
        });
      }
      set('kdag_job_request', body.kdag_job_request);
      set('job_definition_id', definitionId);
    }

    if (body.misfire_policy !== undefined) {
      if (!isValidMisfire(body.misfire_policy)) {
        return reply.status(400).send({ error: `Invalid misfire_policy: ${body.misfire_policy}` });
      }
      set('misfire_policy', body.misfire_policy);
    }

    if (body.catch_up_max !== undefined) {
      if (!Number.isInteger(body.catch_up_max) || body.catch_up_max <= 0) {
        return reply.status(400).send({ error: 'catch_up_max must be a positive integer' });
      }
      set('catch_up_max', body.catch_up_max);
    }

    if (updates.length === 0) {
      return reply.send({ schedule: formatSchedule(existing) });
    }

    params.push(id);
    const row = await querySingle<ScheduleRow>(
      `UPDATE kdag.schedules SET ${updates.join(', ')}, updated_at = NOW()
        WHERE id = $${params.length}${activatingPing ? ' AND enabled = false' : ''}
        RETURNING *`,
      params
    );
    if (!row && activatingPing) {
      const current = await querySingle<ScheduleRow>(`SELECT * FROM kdag.schedules WHERE id = $1`, [id]);
      if (!current) return reply.status(404).send({ error: 'Schedule not found' });
      return reply.send({ schedule: formatSchedule(current) });
    }
    if (activatingPing) {
      await processSchedules(id);
      const current = await querySingle<ScheduleRow>(`SELECT * FROM kdag.schedules WHERE id = $1`, [id]);
      return reply.send({ schedule: formatSchedule(current!) });
    }
    return reply.send({ schedule: formatSchedule(row!) });
  });

  fastify.delete('/schedules/:id', async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply
  ) => {
    const { id } = request.params;
    const result = await query<{ id: string }>(`DELETE FROM kdag.schedules WHERE id = $1 RETURNING id`, [id]);
    if (result.length === 0) return reply.status(404).send({ error: 'Schedule not found' });
    return reply.status(204).send();
  });

  fastify.post('/schedules/:id/run-now', async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply
  ) => {
    const { id } = request.params;
    const row = await querySingle<ScheduleRow>(`SELECT * FROM kdag.schedules WHERE id = $1`, [id]);
    if (!row) return reply.status(404).send({ error: 'Schedule not found' });

    // Use NOW with millisecond precision as occurrence_at — collision with a
    // background tick's fire_once/skip occurrence (which uses the persisted
    // next_run_at) is virtually impossible because next_run_at is on a cron
    // boundary while NOW is millisecond-precise.
    const occurrence = new Date();
    const claim = await querySingle<{ id: string }>(
      `INSERT INTO kdag.schedule_fires (schedule_id, occurrence_at, status)
       VALUES ($1, $2, 'claimed')
       ON CONFLICT (schedule_id, occurrence_at) DO NOTHING
       RETURNING id`,
      [row.id, occurrence]
    );
    if (!claim) {
      return reply.status(409).send({ error: 'Concurrent fire claimed this occurrence — try again' });
    }
    try {
      const { jobId, runId } = await createAndRunKdagJobFromRequest(
        row.kdag_job_request,
        {},
        { kind: 'schedule', id: row.id }
      );
      await query(
        `UPDATE kdag.schedule_fires
            SET status = 'queued', job_id = $2, run_id = $3, resolved_at = NOW()
          WHERE id = $1`,
        [claim.id, jobId, runId]
      );
      return reply.status(202).send({ fire_id: claim.id, job_id: jobId, run_id: runId });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const isKnown = err instanceof KdagJobRequestError;
      const failedAfterCreate = isKnown && (err.statusCode === 409 || err.statusCode === 429);
      // Post-create errors carry the orphaned jobId in err.extra so the ledger
      // can link the row back to the kdag.jobs entry.
      const orphanedJobId = (failedAfterCreate && typeof err.extra?.jobId === 'string') ? err.extra.jobId : null;
      await query(
        `UPDATE kdag.schedule_fires
            SET status = $2, job_id = COALESCE($4, job_id), error = $3, resolved_at = NOW()
          WHERE id = $1`,
        [claim.id, failedAfterCreate ? 'failed_to_run' : 'failed_to_create', message, orphanedJobId]
      );
      const status = isKnown ? err.statusCode : 500;
      return reply.status(status).send({ error: message, fire_id: claim.id, ...(orphanedJobId ? { job_id: orphanedJobId } : {}) });
    }
  });

  // ── Triggers ──

  fastify.get('/triggers', async (
    request: FastifyRequest<{ Querystring: ListScheduleQuery }>,
    reply: FastifyReply
  ) => {
    const limit = Math.min(parseInt(request.query.limit ?? '50', 10) || 50, 200);
    const offset = parseInt(request.query.offset ?? '0', 10) || 0;
    const enabledFilter = request.query.enabled;

    const conditions: string[] = [];
    const params: unknown[] = [];
    if (enabledFilter === 'true' || enabledFilter === 'false') {
      params.push(enabledFilter === 'true');
      conditions.push(`t.enabled = $${params.length}`);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const totalRow = await querySingle<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM kdag.triggers t ${where}`,
      params
    );
    params.push(limit);
    params.push(offset);
    const rows = await query<TriggerRow & TriggerLastFireCols>(
      `SELECT t.*,
              lf.status                AS last_fire_status,
              lf.debounce_window_start AS last_fire_window_start,
              lf.job_id                AS last_fire_job_id
         FROM kdag.triggers t
         LEFT JOIN LATERAL (
           SELECT status, debounce_window_start, job_id
             FROM kdag.trigger_fires
            WHERE trigger_id = t.id
            ORDER BY claimed_at DESC
            LIMIT 1
         ) lf ON true
         ${where}
        ORDER BY t.created_at DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    return reply.send({
      triggers: rows.map(r => formatTrigger(r)),
      pagination: {
        total_count: parseInt(totalRow?.count ?? '0', 10),
        limit,
        offset,
        has_more: offset + limit < parseInt(totalRow?.count ?? '0', 10),
      },
    });
  });

  fastify.post('/triggers', async (
    request: FastifyRequest<{ Body: CreateTriggerBody }>,
    reply: FastifyReply
  ) => {
    const body = request.body;
    const actionType = body?.action_type ?? 'kdag_job';
    if (actionType !== 'kdag_job' && actionType !== 'notification') {
      return reply.status(400).send({ error: `action_type must be 'kdag_job' or 'notification' (got '${actionType}')` });
    }
    if (!body?.name || !body.condition_type) {
      return reply.status(400).send({ error: 'name and condition_type are required' });
    }
    if (actionType === 'kdag_job' && !body.kdag_job_request) {
      return reply.status(400).send({ error: 'kdag_job_request is required for action_type=kdag_job' });
    }
    if (actionType === 'notification' && body.kdag_job_request) {
      return reply.status(400).send({ error: 'kdag_job_request must be omitted for action_type=notification' });
    }
    if (!isKnownConditionType(body.condition_type)) {
      return reply.status(400).send({ error: `Unknown condition_type: ${body.condition_type}` });
    }
    // Evaluator capability: a notification action requires an evaluator whose
    // matches carry a notification payload. Pairing notification with a
    // job-only evaluator would record 'notified' fires with no bell.
    const allowedActions = allowedActionTypesFor(body.condition_type);
    if (!allowedActions.includes(actionType)) {
      return reply.status(400).send({
        error: `condition_type '${body.condition_type}' does not support action_type '${actionType}' (supports: ${allowedActions.join(', ')})`,
      });
    }
    // Evaluator-level config validation: refuse bad config up front instead of
    // silently producing zero matches forever.
    const evaluator = getEvaluator(body.condition_type);
    if (evaluator?.validateConfig) {
      const err = evaluator.validateConfig(body.condition_config ?? {});
      if (err) return reply.status(400).send({ error: `Invalid condition_config: ${err}` });
    }
    const debounce = body.debounce_seconds ?? 600;
    if (!Number.isInteger(debounce) || debounce <= 0) {
      return reply.status(400).send({ error: 'debounce_seconds must be a positive integer' });
    }

    // kdag_job triggers resolve + require a definition; notification triggers
    // carry neither a definition nor a request (the action-shape CHECK enforces
    // this at the DB level too).
    let definitionId: string | null = null;
    if (actionType === 'kdag_job') {
      try {
        definitionId = await resolveDefinitionId(body.kdag_job_request!);
      } catch (err) {
        if (err instanceof KdagJobRequestError) {
          return reply.status(err.statusCode).send({ error: err.message });
        }
        throw err;
      }
      if (!definitionId) {
        return reply.status(400).send({
          error: 'kdag_job_request must resolve to a job_definitions row (job_type=session_summary with a mode, or an explicit definition_key)',
        });
      }
    }

    const row = await querySingle<TriggerRow>(
      `INSERT INTO kdag.triggers
         (name, description, enabled, condition_type, condition_config,
          debounce_seconds, action_type, job_definition_id, kdag_job_request,
          notify_on_completion, created_by_session_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING *`,
      [
        body.name,
        body.description ?? null,
        body.enabled !== false,
        body.condition_type,
        JSON.stringify(body.condition_config ?? {}),
        debounce,
        actionType,
        definitionId,
        actionType === 'kdag_job' ? body.kdag_job_request : null,
        body.notify_on_completion !== false,
        body.created_by_session_id ?? null,
      ]
    );
    log.info({ triggerId: row!.id, name: body.name, actionType }, 'Trigger created');
    return reply.status(201).send({ trigger: formatTrigger(row!) });
  });

  fastify.get('/triggers/:id', async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply
  ) => {
    const { id } = request.params;
    const row = await querySingle<TriggerRow>(`SELECT * FROM kdag.triggers WHERE id = $1`, [id]);
    if (!row) return reply.status(404).send({ error: 'Trigger not found' });
    const fires = await query<TriggerFireRow>(
      `SELECT id, trigger_id, dedupe_key, debounce_window_start, status, job_id, run_id, error, claimed_at, resolved_at
         FROM kdag.trigger_fires
        WHERE trigger_id = $1
        ORDER BY claimed_at DESC
        LIMIT 5`,
      [id]
    );
    return reply.send({ trigger: formatTrigger(row, fires) });
  });

  fastify.patch('/triggers/:id', async (
    request: FastifyRequest<{ Params: { id: string }; Body: UpdateTriggerBody }>,
    reply: FastifyReply
  ) => {
    const { id } = request.params;
    const body = request.body || {};

    const existing = await querySingle<TriggerRow>(`SELECT * FROM kdag.triggers WHERE id = $1`, [id]);
    if (!existing) return reply.status(404).send({ error: 'Trigger not found' });

    const updates: string[] = [];
    const params: unknown[] = [];
    const set = (col: string, val: unknown) => {
      params.push(val);
      updates.push(`${col} = $${params.length}`);
    };

    if (body.name !== undefined) set('name', body.name);
    if (body.description !== undefined) set('description', body.description);
    if (body.enabled !== undefined) set('enabled', body.enabled);
    if (body.condition_type !== undefined) {
      if (!isKnownConditionType(body.condition_type)) {
        return reply.status(400).send({ error: `Unknown condition_type: ${body.condition_type}` });
      }
      // The (effective action_type, new condition_type) pair must be compatible.
      // action_type is immutable post-create, so the effective action is the
      // existing row's.
      const allowed = allowedActionTypesFor(body.condition_type);
      if (!allowed.includes(existing.action_type)) {
        return reply.status(400).send({
          error: `condition_type '${body.condition_type}' does not support this trigger's action_type '${existing.action_type}' (supports: ${allowed.join(', ')})`,
        });
      }
      set('condition_type', body.condition_type);
    }
    if (body.condition_config !== undefined) set('condition_config', JSON.stringify(body.condition_config));
    // Re-validate the effective (post-patch) condition_type + condition_config
    // pair when either side changed, so a bad PATCH fails loudly too.
    if (body.condition_type !== undefined || body.condition_config !== undefined) {
      const effectiveType = body.condition_type ?? existing.condition_type;
      const effectiveConfig = body.condition_config ?? existing.condition_config;
      const evaluator = getEvaluator(effectiveType);
      if (evaluator?.validateConfig) {
        const err = evaluator.validateConfig(effectiveConfig);
        if (err) return reply.status(400).send({ error: `Invalid condition_config: ${err}` });
      }
      // Plan 019ea8cb: the user explicitly changed the broken predicate, so
      // give the new config a fresh tick. Clear is_healthy + error fields;
      // the next processTriggers tick will repopulate them based on the
      // post-patch state. Other PATCH-able fields (name, description,
      // enabled, debounce_seconds, notify_on_completion, kdag_job_request)
      // don't touch health — only meddling with the broken thing does.
      set('is_healthy', true);
      set('last_eval_error', null);
      set('last_eval_error_at', null);
      set('consecutive_eval_errors', 0);
    }
    if (body.debounce_seconds !== undefined) {
      if (!Number.isInteger(body.debounce_seconds) || body.debounce_seconds <= 0) {
        return reply.status(400).send({ error: 'debounce_seconds must be a positive integer' });
      }
      set('debounce_seconds', body.debounce_seconds);
    }
    if (body.action_type !== undefined && body.action_type !== existing.action_type) {
      // Flipping action_type would have to atomically set/clear the job columns
      // to satisfy the action-shape CHECK; not worth supporting in v1. Create a
      // new trigger instead.
      return reply.status(400).send({ error: 'action_type cannot be changed after creation — create a new trigger' });
    }
    if (body.kdag_job_request !== undefined) {
      if (existing.action_type === 'notification') {
        return reply.status(400).send({ error: 'kdag_job_request cannot be set on a notification trigger' });
      }
      let definitionId: string | null;
      try {
        definitionId = await resolveDefinitionId(body.kdag_job_request);
      } catch (err) {
        if (err instanceof KdagJobRequestError) {
          return reply.status(err.statusCode).send({ error: err.message });
        }
        throw err;
      }
      if (!definitionId) {
        return reply.status(400).send({ error: 'kdag_job_request must resolve to a job_definitions row' });
      }
      set('kdag_job_request', body.kdag_job_request);
      set('job_definition_id', definitionId);
    }
    if (body.notify_on_completion !== undefined) set('notify_on_completion', body.notify_on_completion);

    if (updates.length === 0) {
      return reply.send({ trigger: formatTrigger(existing) });
    }
    params.push(id);
    const row = await querySingle<TriggerRow>(
      `UPDATE kdag.triggers SET ${updates.join(', ')}, updated_at = NOW()
        WHERE id = $${params.length}
        RETURNING *`,
      params
    );
    return reply.send({ trigger: formatTrigger(row!) });
  });

  fastify.delete('/triggers/:id', async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply
  ) => {
    const { id } = request.params;
    const result = await query<{ id: string }>(`DELETE FROM kdag.triggers WHERE id = $1 RETURNING id`, [id]);
    if (result.length === 0) return reply.status(404).send({ error: 'Trigger not found' });
    return reply.status(204).send();
  });

  // Dry-run: evaluate the condition and return matches WITHOUT firing.
  fastify.post('/triggers/:id/evaluate', async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply
  ) => {
    const { id } = request.params;
    const row = await querySingle<TriggerRow>(`SELECT * FROM kdag.triggers WHERE id = $1`, [id]);
    if (!row) return reply.status(404).send({ error: 'Trigger not found' });
    const evaluator = getEvaluator(row.condition_type);
    if (!evaluator) {
      return reply.status(400).send({ error: `Unknown condition_type: ${row.condition_type}` });
    }
    try {
      const matches = await evaluator.evaluate(row.condition_config);

      // Resolve a human-readable label per match so the dry-run can name the
      // matched sessions, not just count them. Dedupe keys begin with
      // "session:<id>" but may carry more segments (the advisory key is
      // "session:<id>:summary:...:compaction:...:threshold:...:step:..."), so
      // extract ONLY the id segment between "session:" and the next ":".
      // (Taking the whole tail as the id sent a malformed value into the lookup —
      // a 500 for any multi-segment key.) Session ids are not all UUID-shaped:
      // subagent transcripts use an agent-<hex> form, which is why the query
      // casts to text[] rather than uuid[].
      const sessionIdOf = (dedupeKey: string): string | null => {
        if (!dedupeKey.startsWith('session:')) return null;
        const rest = dedupeKey.slice('session:'.length);
        const colon = rest.indexOf(':');
        return colon === -1 ? rest : rest.slice(0, colon);
      };

      const sessionIds = matches
        .map(m => sessionIdOf(m.dedupeKey))
        .filter((v): v is string => v !== null);

      const labelBySessionId = new Map<string, string>();
      if (sessionIds.length > 0) {
        const rows = await query<{ nickname: string | null; id: string }>(
          `SELECT id, nickname FROM sessions WHERE id = ANY($1::text[])`,
          [sessionIds]
        );
        for (const r of rows) {
          labelBySessionId.set(
            r.id,
            r.nickname ?? `session ${r.id.slice(0, 8)}`
          );
        }
      }

      const labelFor = (dedupeKey: string): string | null => {
        const sessionId = sessionIdOf(dedupeKey)
        if (sessionId === null) return null;
        return labelBySessionId.get(sessionId) ?? `session ${sessionId.slice(0, 8)}`;
      };

      return reply.send({
        condition_type: row.condition_type,
        match_count: matches.length,
        matches: matches.map(m => ({
          dedupe_key: m.dedupeKey,
          label: labelFor(m.dedupeKey),
          override: m.override ?? null,
        })),
      });
    } catch (err) {
      return reply.status(500).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // List known condition evaluators (for the trigger create UI).
  fastify.get('/condition-types', async (_request: FastifyRequest, reply: FastifyReply) => {
    return reply.send({
      condition_types: listEvaluators().map(e => ({ type: e.type, description: e.description })),
    });
  });

  fastify.get('/stuck-claims', async (
    _request: FastifyRequest,
    reply: FastifyReply
  ) => {
    const status = await getTaskRunnerStatus();
    const thresholdSecs = Math.max(1, Math.floor((status.intervalMs * 3) / 1000));

    const scheduleRows = await query<FireRow>(
      `SELECT id, schedule_id, occurrence_at, status, job_id, run_id, error, claimed_at, resolved_at
         FROM kdag.schedule_fires
        WHERE status = 'claimed'
          AND claimed_at < NOW() - make_interval(secs => $1)
        ORDER BY claimed_at ASC
        LIMIT 100`,
      [thresholdSecs]
    );
    const triggerRows = await query<TriggerFireRow>(
      `SELECT id, trigger_id, dedupe_key, debounce_window_start, status, job_id, run_id, error, claimed_at, resolved_at
         FROM kdag.trigger_fires
        WHERE status = 'claimed'
          AND claimed_at < NOW() - make_interval(secs => $1)
        ORDER BY claimed_at ASC
        LIMIT 100`,
      [thresholdSecs]
    );

    return reply.send({
      stuck_claims: [
        ...scheduleRows.map(r => ({ ...formatFire(r), source_table: 'schedule_fires' as const })),
        ...triggerRows.map(r => ({ ...formatTriggerFire(r), source_table: 'trigger_fires' as const })),
      ].sort((a, b) => a.claimed_at.localeCompare(b.claimed_at)),
    });
  });

  fastify.get('/status', async (_request: FastifyRequest, reply: FastifyReply) => {
    const status = await getTaskRunnerStatus();
    return reply.send(status);
  });
}
