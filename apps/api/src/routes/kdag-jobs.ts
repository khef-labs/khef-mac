/**
 * Job routes.
 * Prefix: /api/kdag
 */

import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { query, querySingle } from '../db/client';
import { executeJob, retryJobRun, rerunJobFromStep, hasPoolCapacity, cancelJobProcess, checkBackendAvailability, getQueueState } from '../services/kdag-executor';
import { getJobErrors, clearJobErrors } from '../services/job-errors';
import { logger } from '../lib/logger';
import {
  KdagJobRequestBody,
  KdagJobRequestError,
  createKdagJobFromRequest,
  resolveSummaryModelFallback,
  planKdagJobFromRequest,
} from '../services/task-runner/job-request';

const log = logger.child({ component: 'kdag-jobs' });

interface JobListQuery {
  status?: string;
  project?: string;
  job_type?: string;
  definition_key?: string;
  sort?: string;
  order?: string;
  limit?: string;
  offset?: string;
}

export default async function promptJobRoutes(fastify: FastifyInstance) {
  /**
   * POST /api/prompt/job - Create a new job with inputs
   */
  fastify.post('/job', async (
    request: FastifyRequest<{ Body: KdagJobRequestBody & { notify_session_id?: string | null; notify_os_banner?: boolean } }>,
    reply: FastifyReply
  ) => {
    try {
      // notify_* fields are delivery metadata — extract and strip so they don't
      // end up in the persisted request_payload / job_inputs.
      const { notify_session_id, notify_os_banner, ...body } = request.body;
      const notifyTarget = (notify_session_id || notify_os_banner !== undefined)
        ? {
            liveSessionId: notify_session_id ?? null,
            osBanner: notify_os_banner === true,
          }
        : undefined;
      const result = await createKdagJobFromRequest(body, undefined, notifyTarget);
      return reply.status(201).send({
        job: {
          id: result.jobId,
          job_type: result.jobType,
          definition_key: result.definitionKey,
          created_at: result.createdAt,
        },
      });
    } catch (err) {
      if (err instanceof KdagJobRequestError) {
        return reply.status(err.statusCode).send({ error: err.message, ...(err.extra || {}) });
      }
      throw err;
    }
  });

  /**
   * POST /api/kdag/job/plan - Dry run. Validates the same body as POST /job and
   * reports what the job would process (session chunks, transcript size,
   * map_reduce batch count) without creating a job. Same 400/409 surface.
   */
  fastify.post('/job/plan', async (
    request: FastifyRequest<{ Body: KdagJobRequestBody & { notify_session_id?: string | null; notify_os_banner?: boolean } }>,
    reply: FastifyReply
  ) => {
    try {
      const { notify_session_id: _n, notify_os_banner: _b, ...body } = request.body;
      const plan = await planKdagJobFromRequest(body);
      return reply.status(200).send({ plan });
    } catch (err) {
      if (err instanceof KdagJobRequestError) {
        return reply.status(err.statusCode).send({ error: err.message, ...(err.extra || {}) });
      }
      throw err;
    }
  });

  /**
   * POST /api/prompt/job/:id/run - Start or queue a job
   */
  fastify.post('/job/:id/run', async (
    request: FastifyRequest<{ Params: { id: string }; Body?: { model?: string; cli_flags?: Record<string, unknown>; step_timeout_ms?: number; batch_delay_ms?: number; assistant_handle?: string; queue?: boolean; notify_session_id?: string | null; notify_os_banner?: boolean } }>,
    reply: FastifyReply
  ) => {
    const { id } = request.params;
    const body = request.body || {};
    const shouldQueue = body.queue !== false; // default true

    const job = await querySingle<{ id: string }>(
      'SELECT id FROM kdag.jobs WHERE id = $1',
      [id]
    );

    if (!job) {
      return reply.status(404).send({ error: 'Job not found' });
    }

    // If the caller wants to (re)set completion-notification delivery metadata,
    // do it BEFORE we start/queue a run so the notifier sees the right value
    // when the run completes. Reject if the job has already completed — at
    // that point there's nothing to notify on and the request is ambiguous.
    if (body.notify_session_id !== undefined || body.notify_os_banner !== undefined) {
      const latestRun = await querySingle<{ status: string }>(
        `SELECT status FROM kdag.job_runs WHERE job_id = $1 ORDER BY created_at DESC LIMIT 1`,
        [id]
      );
      if (latestRun?.status === 'completed') {
        return reply.status(409).send({
          error: 'Cannot set notification delivery metadata on a job whose latest run is completed',
        });
      }
    }
    if (body.notify_session_id !== undefined) {
      await query(
        'UPDATE kdag.jobs SET notify_session_id = $1 WHERE id = $2',
        [body.notify_session_id, id]
      );
    }
    if (body.notify_os_banner !== undefined) {
      await query(
        'UPDATE kdag.jobs SET notify_os_banner = $1 WHERE id = $2',
        [body.notify_os_banner === true, id]
      );
    }

    // Switch assistant if requested
    if (body.assistant_handle) {
      const assistant = await querySingle<{ id: string }>(
        'SELECT id FROM assistants WHERE handle = $1',
        [body.assistant_handle]
      );
      if (!assistant) {
        return reply.status(400).send({ error: `Unknown assistant: ${body.assistant_handle}` });
      }
      await query('UPDATE kdag.jobs SET assistant_id = $1 WHERE id = $2', [assistant.id, id]);
    }

    // Explicit request model wins; summary jobs fall back to summary.defaultModel.
    // Resolved after the assistant switch so the claude-code-only guard sees the
    // assistant that will actually run.
    const model = body.model || (await resolveSummaryModelFallback(id)) || null;

    if (!hasPoolCapacity()) {
      if (!shouldQueue) {
        return reply.status(409).send({ error: 'Worker pool is full' });
      }
      // Check queue capacity
      const queueSize = await querySingle<{ count: string }>(
        "SELECT COUNT(*)::text AS count FROM kdag.job_queue",
        []
      );
      if (parseInt(queueSize!.count, 10) >= 20) {
        return reply.status(429).send({ error: 'Queue is full (max 20)' });
      }
      // Create a queued run record
      const run = await querySingle<{ id: string }>(
        `INSERT INTO kdag.job_runs (job_id, status, model, cli_flags)
         VALUES ($1, 'queued', $2, $3)
         RETURNING id`,
        [id, model, body.cli_flags ? JSON.stringify(body.cli_flags) : null]
      );
      // Insert into persistent queue
      await query(
        `INSERT INTO kdag.job_queue (job_id, run_id, step_timeout_ms, batch_delay_ms, is_retry)
         VALUES ($1, $2, $3, $4, false)`,
        [id, run!.id, body.step_timeout_ms || null, body.batch_delay_ms || null]
      );
      const posResult = await querySingle<{ position: string }>(
        "SELECT COUNT(*)::text AS position FROM kdag.job_queue WHERE created_at <= (SELECT created_at FROM kdag.job_queue WHERE run_id = $1)",
        [run!.id]
      );
      const position = parseInt(posResult!.position, 10);
      log.info({ jobId: id, runId: run!.id, position }, 'Job queued');
      return reply.status(202).send({ status: 'queued', job_id: id, run_id: run!.id, position });
    }

    // Start execution in the background — don't await
    executeJob(id, { model: model || undefined, cliFlags: body.cli_flags, stepTimeoutMs: body.step_timeout_ms, batchDelayMs: body.batch_delay_ms }).catch(err => {
      log.error({ jobId: id, err: err.message }, 'Unhandled job execution error');
    });

    return reply.status(202).send({ status: 'started', job_id: id });
  });

  /**
   * GET /api/prompt/jobs - List jobs with latest run status
   */
  fastify.get('/jobs', async (
    request: FastifyRequest<{ Querystring: JobListQuery }>,
    reply: FastifyReply
  ) => {
    const { status, project, job_type, definition_key, sort, order, limit = '20', offset = '0' } = request.query;
    const limitNum = Math.min(parseInt(limit, 10) || 20, 100);
    const offsetNum = parseInt(offset, 10) || 0;

    const conditions: string[] = [];
    const params: any[] = [];
    let paramIndex = 1;

    if (status) {
      const statuses = status.split(',').map(s => s.trim()).filter(Boolean);
      if (statuses.length === 1) {
        const s = statuses[0];
        if (s === 'active') {
          conditions.push(`lr.status = 'running'`);
        } else if (s === 'pending') {
          conditions.push(`(lr.status = 'pending' OR lr.status IS NULL)`);
        } else {
          conditions.push(`lr.status = $${paramIndex++}`);
          params.push(s);
        }
      } else {
        // Multi-status: expand 'active' to 'running', 'pending' includes NULL
        const dbStatuses = statuses.map(s => s === 'active' ? 'running' : s);
        const hasPending = statuses.includes('pending');
        const nonPending = dbStatuses.filter(s => s !== 'pending');
        const parts: string[] = [];
        if (nonPending.length > 0) {
          parts.push(`lr.status = ANY($${paramIndex++})`);
          params.push(nonPending);
        }
        if (hasPending) {
          parts.push(`lr.status = 'pending'`);
          parts.push(`lr.status IS NULL`);
        }
        conditions.push(`(${parts.join(' OR ')})`);
      }
    }
    if (project) {
      conditions.push(`(p.handle = $${paramIndex} OR p.name = $${paramIndex})`);
      params.push(project);
      paramIndex++;
    }
    if (job_type) {
      conditions.push(`jt.key = $${paramIndex++}`);
      params.push(job_type);
    }
    if (definition_key) {
      const defKeys = definition_key.split(',').map(k => k.trim()).filter(Boolean);
      if (defKeys.length === 1) {
        conditions.push(`jd.key = $${paramIndex++}`);
        params.push(defKeys[0]);
      } else if (defKeys.length > 1) {
        conditions.push(`jd.key = ANY($${paramIndex++})`);
        params.push(defKeys);
      }
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const sql = `
      SELECT
        j.id, jt.key as job_type, j.requested_by, j.created_at,
        j.notify_session_id, j.notify_os_banner,
        a.handle as assistant_handle,
        p.id::text as project_id,
        p.handle as project_handle,
        p.name as project_name,
        jd.key as definition_key,
        jd.name as definition_name,
        sess.name as session_name,
        sess.nickname as session_nickname,
          sess.id as session_id,
          summary.id as summary_snapshot_id,
          summary.session_id as summary_session_id,
        lr.id as run_id, lr.status as run_status, lr.model,
        lr.exit_code, lr.duration_ms, lr.error,
        lr.started_at as run_started_at, lr.completed_at as run_completed_at,
        (SELECT COUNT(*) FROM kdag.job_steps s WHERE s.job_run_id = lr.id) as step_count,
        (SELECT COUNT(*) FROM kdag.job_steps s WHERE s.job_run_id = lr.id AND s.status = 'completed') as steps_completed
      FROM kdag.jobs j
      JOIN kdag.job_types jt ON jt.id = j.job_type_id
      JOIN assistants a ON a.id = j.assistant_id
      LEFT JOIN projects p ON p.id = j.project_id
      LEFT JOIN kdag.job_definitions jd ON jd.id = j.definition_id
      LEFT JOIN LATERAL (
          SELECT s.id, s.name, s.nickname
        FROM kdag.job_inputs ji
        JOIN kdag.input_types it ON it.id = ji.input_type_id
        JOIN sessions s ON s.id = ji.ref_id
        WHERE ji.job_id = j.id AND ji.ref_type = 'session' AND it.key = 'transcript'
        LIMIT 1
      ) sess ON true
      LEFT JOIN LATERAL (
        SELECT * FROM kdag.job_runs WHERE job_id = j.id ORDER BY created_at DESC LIMIT 1
      ) lr ON true
        LEFT JOIN LATERAL (
          SELECT sss.id, COALESCE(sss.source_session_id, sss.session_id) AS session_id
          FROM session_summary_snapshots sss
          WHERE sss.job_run_id = lr.id AND sss.trashed_at IS NULL
          ORDER BY sss.created_at DESC LIMIT 1
        ) summary ON true
      ${whereClause}
      ORDER BY ${(() => {
        const sortMap: Record<string, string> = {
          created_at: 'j.created_at',
          updated_at: 'COALESCE(lr.completed_at, lr.created_at, j.created_at)',
          last_run: 'COALESCE(lr.completed_at, lr.created_at, j.created_at)',
          type: 'COALESCE(jd.name, jt.key)',
          project: 'COALESCE(p.name, \'\')',
          status: 'COALESCE(lr.status, \'pending\')',
          duration: 'COALESCE(lr.duration_ms, 0)',
        };
        const col = sortMap[sort || ''] || 'COALESCE(lr.completed_at, lr.created_at, j.created_at)';
        const dir = order === 'asc' ? 'ASC' : 'DESC';
        return `${col} ${dir}`;
      })()}
      LIMIT $${paramIndex++} OFFSET $${paramIndex++}
    `;
    params.push(limitNum, offsetNum);

    const jobs = await query(sql, params);

    const countParams = params.slice(0, -2);

    const countSql = `
      SELECT COUNT(*) as count
      FROM kdag.jobs j
      JOIN kdag.job_types jt ON jt.id = j.job_type_id
      JOIN assistants a ON a.id = j.assistant_id
      LEFT JOIN projects p ON p.id = j.project_id
      LEFT JOIN kdag.job_definitions jd ON jd.id = j.definition_id
      LEFT JOIN LATERAL (
        SELECT * FROM kdag.job_runs WHERE job_id = j.id ORDER BY created_at DESC LIMIT 1
      ) lr ON true
      ${whereClause}
    `;

    const statusCountsSql = `
      SELECT COALESCE(lr.status, 'pending') as status, COUNT(*)::int as count
      FROM kdag.jobs j
      LEFT JOIN LATERAL (
        SELECT status FROM kdag.job_runs WHERE job_id = j.id ORDER BY created_at DESC LIMIT 1
      ) lr ON true
      GROUP BY COALESCE(lr.status, 'pending')
    `;

    const jobTypeCountsSql = `
      SELECT jt.key as job_type, COUNT(*)::int as count
      FROM kdag.jobs j
      JOIN kdag.job_types jt ON jt.id = j.job_type_id
      GROUP BY jt.key
    `;

    const [countResult, statusRows, jobTypeRows] = await Promise.all([
      querySingle<{ count: string }>(countSql, countParams),
      query<{ status: string; count: number }>(statusCountsSql),
      query<{ job_type: string; count: number }>(jobTypeCountsSql),
    ]);
    const total = parseInt(countResult?.count ?? '0', 10);

    const status_counts: Record<string, number> = {};
    for (const row of statusRows) {
      status_counts[row.status] = row.count;
    }

    const job_type_counts: Record<string, number> = {};
    for (const row of jobTypeRows) {
      job_type_counts[row.job_type] = row.count;
    }

    return {
      jobs: jobs.map(j => ({
        id: j.id,
        job_type: j.job_type,
        definition_key: j.definition_key || null,
        definition_name: j.definition_name || null,
        requested_by: j.requested_by,
        notify_session_id: j.notify_session_id || null,
        notify_os_banner: j.notify_os_banner,
        assistant_handle: j.assistant_handle,
        project_id: j.project_id || null,
        project_handle: j.project_handle,
        project_name: j.project_name,
        session_name: j.session_name || null,
          session_id: j.session_id || null,
        session_nickname: j.session_nickname || null,
        latest_run: j.run_id ? {
          id: j.run_id,
          status: j.run_status,
          model: j.model,
          exit_code: j.exit_code,
          duration_ms: j.duration_ms,
          error: j.error,
          step_count: parseInt(j.step_count, 10),
          steps_completed: parseInt(j.steps_completed, 10),
          started_at: j.run_started_at,
          completed_at: j.run_completed_at,
            summary_snapshot_id: j.summary_snapshot_id || null,
            summary_session_id: j.summary_session_id || null,
        } : null,
        created_at: j.created_at,
      })),
      pagination: {
        total_count: total,
        limit: limitNum,
        offset: offsetNum,
        has_more: offsetNum + limitNum < total,
      },
      status_counts,
      job_type_counts,
    };
  });

  /**
   * GET /api/prompt/jobs/types - List valid job types
   */
  fastify.get('/jobs/types', async () => {
    const types = await query<{ key: string; description: string }>(
      `SELECT key, description
         FROM kdag.job_types
        WHERE key <> 'session_rehydrate'
        ORDER BY id`
    );
    return { job_types: types };
  });

  /**
   * GET /api/prompt/job/:id - Get job details + inputs + latest run + output
   */
  fastify.get('/job/:id', async (
    request: FastifyRequest<{ Params: { id: string }; Querystring: { include_content?: string } }>,
    reply: FastifyReply
  ) => {
    const { id } = request.params;
    const includeContent = request.query.include_content === 'true';

    const job = await querySingle<any>(
      `SELECT j.id, j.definition_id, jt.key as job_type, j.requested_by, j.created_at,
              j.notify_session_id, j.notify_os_banner,
              a.handle as assistant_handle,
              p.id::text as project_id, p.handle as project_handle, p.name as project_name,
              jd.key as definition_key, jd.name as definition_name,
              -- For session-scoped jobs (e.g. session_summary), surface the
              -- session this job covers. One identifier now: the file UUID is
              -- both the sessions primary key and the value MCP tools speak.
              -- Sourced from the job's transcript input pointing at a session.
              sess.id as session_id,
              sess.nickname as session_nickname
       FROM kdag.jobs j
       JOIN kdag.job_types jt ON jt.id = j.job_type_id
       JOIN assistants a ON a.id = j.assistant_id
       LEFT JOIN projects p ON p.id = j.project_id
       LEFT JOIN kdag.job_definitions jd ON jd.id = j.definition_id
       LEFT JOIN LATERAL (
         SELECT s.id, s.nickname
           FROM kdag.job_inputs ji
           JOIN kdag.input_types it ON it.id = ji.input_type_id
           JOIN sessions s ON s.id = ji.ref_id
          WHERE ji.job_id = j.id
            AND ji.ref_type = 'session'
            AND it.key = 'transcript'
          LIMIT 1
       ) sess ON true
       WHERE j.id = $1`,
      [id]
    );

    if (!job) {
      return reply.status(404).send({ error: 'Job not found' });
    }

    // Get inputs — optionally include content (but never for large transcripts)
    const inputSql = includeContent
      ? `SELECT ji.id, it.key as input_type, length(ji.content) as content_length,
                CASE WHEN it.key = 'transcript' THEN NULL ELSE ji.content END as content,
                ji.ref_type, ji.ref_id, ji.created_at
         FROM kdag.job_inputs ji
         JOIN kdag.input_types it ON it.id = ji.input_type_id
         WHERE ji.job_id = $1
         ORDER BY ji.created_at`
      : `SELECT ji.id, it.key as input_type, length(ji.content) as content_length, ji.ref_type, ji.ref_id, ji.created_at
         FROM kdag.job_inputs ji
         JOIN kdag.input_types it ON it.id = ji.input_type_id
         WHERE ji.job_id = $1
         ORDER BY ji.created_at`;

    const inputs = await query<any>(inputSql, [id]);

    // Get runs
    const runs = await query<any>(
      `SELECT jr.id, jr.status, jr.model, jr.exit_code, jr.error, jr.duration_ms,
              jr.started_at, jr.completed_at, jr.created_at,
                summary.id AS summary_snapshot_id, summary.session_id AS summary_session_id,
              (SELECT COUNT(*) FROM kdag.job_steps s WHERE s.job_run_id = jr.id) as step_count,
              (SELECT COUNT(*) FROM kdag.job_steps s WHERE s.job_run_id = jr.id AND s.status = 'completed') as steps_completed
       FROM kdag.job_runs jr
         LEFT JOIN LATERAL (
           SELECT sss.id, COALESCE(sss.source_session_id, sss.session_id) AS session_id
           FROM session_summary_snapshots sss
           WHERE sss.job_run_id = jr.id AND sss.trashed_at IS NULL
           ORDER BY sss.created_at DESC LIMIT 1
         ) summary ON true
       WHERE jr.job_id = $1
       ORDER BY jr.created_at DESC`,
      [id]
    );

    // Get steps for each run
    const runIds = runs.map((r: any) => r.id);
    let stepsByRun: Record<string, any[]> = {};
    if (runIds.length > 0) {
      const stepSql = includeContent
        ? `SELECT js.id, js.job_run_id, js.definition_step_index, js.step_index, js.step_type, js.status, js.input_chars, js.duration_ms,
                  js.input_text,
                  js.output_text,
                  js.metadata,
                  LENGTH(js.input_text) as input_length,
                  LENGTH(js.output_text) as output_length,
                  js.created_at,
                  ds.key as definition_step_key, ds.name as definition_step_name
           FROM kdag.job_steps js
           LEFT JOIN kdag.job_definition_steps ds ON ds.definition_id = $2 AND ds.step_index = js.definition_step_index
           WHERE js.job_run_id = ANY($1)
           ORDER BY js.definition_step_index, js.step_index`
        : `SELECT js.id, js.job_run_id, js.definition_step_index, js.step_index, js.step_type, js.status, js.input_chars, js.duration_ms,
                  LEFT(js.output_text || '', 500) as output_preview,
                  LENGTH(js.output_text) as output_length,
                  js.metadata,
                  js.created_at,
                  ds.key as definition_step_key, ds.name as definition_step_name
           FROM kdag.job_steps js
           LEFT JOIN kdag.job_definition_steps ds ON ds.definition_id = $2 AND ds.step_index = js.definition_step_index
           WHERE js.job_run_id = ANY($1)
           ORDER BY js.definition_step_index, js.step_index`;

      const steps = await query<any>(stepSql, [runIds, job.definition_id || null]);
      for (const step of steps) {
        if (!stepsByRun[step.job_run_id]) stepsByRun[step.job_run_id] = [];
        stepsByRun[step.job_run_id].push({
          id: step.id,
          definition_step_index: step.definition_step_index,
          definition_step_key: step.definition_step_key ?? null,
          definition_step_name: step.definition_step_name ?? null,
          step_index: step.step_index,
          step_type: step.step_type,
          status: step.status,
          input_chars: step.input_chars,
          input_text: step.input_text ?? undefined,
          duration_ms: step.duration_ms,
          output_preview: step.output_text ?? step.output_preview ?? null,
          output_length: step.output_length ? parseInt(step.output_length, 10) : null,
          metadata: step.metadata ?? null,
          created_at: step.created_at,
        });
      }
    }

    // Get outputs per run
    let outputsByRun: Record<string, string> = {};
    const completedRunIds = runs.filter((r: any) => r.status === 'completed').map((r: any) => r.id);
    if (completedRunIds.length > 0) {
      const outputs = await query<{ job_run_id: string; output_text: string }>(
        'SELECT job_run_id, output_text FROM kdag.job_outputs WHERE job_run_id = ANY($1)',
        [completedRunIds]
      );
      for (const o of outputs) {
        outputsByRun[o.job_run_id] = o.output_text;
      }
    }
    // Top-level output for backwards compat (latest completed run)
    const latestCompletedRun = runs.find((r: any) => r.status === 'completed');
    const output = latestCompletedRun ? (outputsByRun[latestCompletedRun.id] || null) : null;

    return {
      job: {
        id: job.id,
        job_type: job.job_type,
        definition_key: job.definition_key || null,
        definition_name: job.definition_name || null,
        requested_by: job.requested_by,
        notify_session_id: job.notify_session_id || null,
        notify_os_banner: job.notify_os_banner,
        assistant_handle: job.assistant_handle,
        project_id: job.project_id || null,
        project_handle: job.project_handle,
        project_name: job.project_name,
        // Session this job summarizes, when applicable (null for non-session jobs).
        session_id: job.session_id || null,
        session_nickname: job.session_nickname || null,
        created_at: job.created_at,
      },
      inputs: inputs.map((i: any) => ({
        id: i.id,
        input_type: i.input_type,
        content_length: parseInt(i.content_length, 10),
        content: i.content || undefined,
        ref_type: i.ref_type,
        ref_id: i.ref_id,
      })),
      runs: runs.map((r: any) => ({
        id: r.id,
        status: r.status,
        model: r.model,
        exit_code: r.exit_code,
        error: r.error,
        duration_ms: r.duration_ms,
        step_count: parseInt(r.step_count, 10),
        steps_completed: parseInt(r.steps_completed, 10),
        steps: stepsByRun[r.id] || [],
        output: outputsByRun[r.id] || null,
        started_at: r.started_at,
        completed_at: r.completed_at,
          summary_snapshot_id: r.summary_snapshot_id || null,
          summary_session_id: r.summary_session_id || null,
        created_at: r.created_at,
      })),
      output,
    };
  });

  /**
   * POST /api/prompt/job/:id/cancel - Cancel a running or queued job
   */
  fastify.post('/job/:id/cancel', async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply
  ) => {
    const { id } = request.params;

    // Check if queued first — remove from queue and mark run as failed
    const dequeued = await querySingle<{ run_id: string }>(
      "DELETE FROM kdag.job_queue WHERE job_id = $1 AND claimed_at IS NULL RETURNING run_id",
      [id]
    );
    if (dequeued) {
      await query(
        "UPDATE kdag.job_runs SET status = 'failed', error = 'Canceled by user (from queue)', completed_at = NOW() WHERE id = $1",
        [dequeued.run_id]
      );
      log.info({ jobId: id, runId: dequeued.run_id, wasQueued: true }, 'Queued job canceled by user');
      return { canceled: true, run_id: dequeued.run_id, was_queued: true };
    }

    // Claimed rows stay in the queue until their worker settles. Mark the
    // request durably so a worker still in setup cannot spawn after cancel.
    const claimed = await querySingle<{ run_id: string }>(
      'UPDATE kdag.job_queue SET cancel_requested = true WHERE job_id = $1 AND claimed_at IS NOT NULL RETURNING run_id',
      [id]
    );
    if (claimed) {
      cancelJobProcess(id);
      await query(
        "UPDATE kdag.job_runs SET status = 'failed', error = 'Canceled by user', completed_at = NOW() WHERE id = $1 AND status IN ('queued', 'running', 'failed')",
        [claimed.run_id]
      );
      await query(
        "UPDATE kdag.job_steps SET status = 'canceled' WHERE job_run_id = $1 AND status IN ('pending', 'running')",
        [claimed.run_id]
      );
      return { canceled: true, run_id: claimed.run_id, was_queued: false };
    }

    // Find the running run for this job
    const runningRun = await querySingle<{ id: string }>(
      "SELECT id FROM kdag.job_runs WHERE job_id = $1 AND status = 'running' LIMIT 1",
      [id]
    );

    if (!runningRun) {
      // Handle orphaned pending runs (no queue entry, not running)
      const pendingRun = await querySingle<{ id: string }>(
        "SELECT id FROM kdag.job_runs WHERE job_id = $1 AND status = 'pending' LIMIT 1",
        [id]
      );
      if (pendingRun) {
        await query(
          "UPDATE kdag.job_runs SET status = 'failed', error = 'Canceled by user (orphaned pending)', completed_at = NOW() WHERE id = $1",
          [pendingRun.id]
        );
        log.info({ jobId: id, runId: pendingRun.id }, 'Orphaned pending job canceled by user');
        return { canceled: true, run_id: pendingRun.id, was_queued: false };
      }
      return reply.status(400).send({ error: 'No running, queued, or pending execution to cancel' });
    }

    // Kill the subprocess if this job is currently executing
    cancelJobProcess(id);

    // Mark run as failed
    await query(
      "UPDATE kdag.job_runs SET status = 'failed', error = 'Canceled by user', completed_at = NOW() WHERE id = $1",
      [runningRun.id]
    );

    // Cancel pending steps
    await query(
      "UPDATE kdag.job_steps SET status = 'canceled' WHERE job_run_id = $1 AND status IN ('pending', 'running')",
      [runningRun.id]
    );

    log.info({ jobId: id, runId: runningRun.id }, 'Job canceled by user');

    return { canceled: true, run_id: runningRun.id, was_queued: false };
  });

  /**
   * POST /api/prompt/job/:id/retry - Retry a failed run (queues if busy)
   */
  fastify.post('/job/:id/retry', async (
    request: FastifyRequest<{ Params: { id: string }; Body?: { model?: string; assistant_handle?: string; step_timeout_ms?: number; batch_delay_ms?: number; queue?: boolean } }>,
    reply: FastifyReply
  ) => {
    const { id } = request.params;
    const body = request.body || {};
    const shouldQueue = body.queue !== false;

    const job = await querySingle<{ id: string }>(
      'SELECT id FROM kdag.jobs WHERE id = $1',
      [id]
    );
    if (!job) {
      return reply.status(404).send({ error: 'Job not found' });
    }

    // Find the latest failed run
    const failedRun = await querySingle<{ id: string }>(
      "SELECT id FROM kdag.job_runs WHERE job_id = $1 AND status = 'failed' ORDER BY created_at DESC LIMIT 1",
      [id]
    );
    if (!failedRun) {
      return reply.status(400).send({ error: 'No failed run to retry' });
    }

    // Switch assistant if requested
    if (body.assistant_handle) {
      const assistant = await querySingle<{ id: string }>(
        'SELECT id FROM assistants WHERE handle = $1',
        [body.assistant_handle]
      );
      if (!assistant) {
        return reply.status(400).send({ error: `Unknown assistant: ${body.assistant_handle}` });
      }
      await query('UPDATE kdag.jobs SET assistant_id = $1 WHERE id = $2', [assistant.id, id]);
    }

    // Explicit request model wins; summary jobs fall back to summary.defaultModel.
    const model = body.model || (await resolveSummaryModelFallback(id)) || null;

    if (!hasPoolCapacity()) {
      if (!shouldQueue) {
        return reply.status(409).send({ error: 'Worker pool is full' });
      }
      // Check queue capacity
      const queueSize = await querySingle<{ count: string }>(
        "SELECT COUNT(*)::text AS count FROM kdag.job_queue",
        []
      );
      if (parseInt(queueSize!.count, 10) >= 20) {
        return reply.status(429).send({ error: 'Queue is full (max 20)' });
      }
      // Create a queued placeholder run for the retry
      const run = await querySingle<{ id: string }>(
        `INSERT INTO kdag.job_runs (job_id, status, model)
         VALUES ($1, 'queued', $2)
         RETURNING id`,
        [id, model]
      );
      // Insert into persistent queue
      await query(
        `INSERT INTO kdag.job_queue (job_id, run_id, step_timeout_ms, batch_delay_ms, is_retry)
         VALUES ($1, $2, $3, $4, true)`,
        [id, run!.id, body.step_timeout_ms || null, body.batch_delay_ms || null]
      );
      const posResult = await querySingle<{ position: string }>(
        "SELECT COUNT(*)::text AS position FROM kdag.job_queue WHERE created_at <= (SELECT created_at FROM kdag.job_queue WHERE run_id = $1)",
        [run!.id]
      );
      const position = parseInt(posResult!.position, 10);
      log.info({ jobId: id, runId: run!.id, position }, 'Retry queued');
      return reply.status(202).send({ status: 'queued', job_id: id, run_id: run!.id, position });
    }

    // Start retry in the background
    retryJobRun(id, failedRun.id, { model: model || undefined, stepTimeoutMs: body.step_timeout_ms, batchDelayMs: body.batch_delay_ms }).catch(err => {
      log.error({ jobId: id, runId: failedRun.id, err: err.message }, 'Unhandled job retry error');
    });

    return reply.status(202).send({ status: 'retrying', job_id: id, run_id: failedRun.id });
  });

  /**
   * POST /api/prompt/job/:id/rerun - Rerun a completed job from a specific step (queues if busy)
   */
  fastify.post('/job/:id/rerun', async (
    request: FastifyRequest<{ Params: { id: string }; Body?: { from_step?: string; from_batch?: number; model?: string; step_timeout_ms?: number; batch_delay_ms?: number; queue?: boolean; notify_session_id?: string | null; notify_os_banner?: boolean } }>,
    reply: FastifyReply
  ) => {
    const { id } = request.params;
    const body = request.body || {};
    const shouldQueue = body.queue !== false;

    if (!body.from_step) {
      return reply.status(400).send({ error: 'from_step is required' });
    }

    const job = await querySingle<{ id: string; definition_id: string | null }>(
      'SELECT id, definition_id FROM kdag.jobs WHERE id = $1',
      [id]
    );
    if (!job) {
      return reply.status(404).send({ error: 'Job not found' });
    }
    if (!job.definition_id) {
      return reply.status(400).send({ error: 'Rerun from step is only supported for definition-driven jobs' });
    }

    // Validate from_step key exists in the definition
    const stepRow = await querySingle<{ key: string }>(
      'SELECT key FROM kdag.job_definition_steps WHERE definition_id = $1 AND key = $2',
      [job.definition_id, body.from_step]
    );
    if (!stepRow) {
      const validKeys = await query<{ key: string }>(
        'SELECT key FROM kdag.job_definition_steps WHERE definition_id = $1 ORDER BY step_index',
        [job.definition_id]
      );
      return reply.status(400).send({
        error: `Step '${body.from_step}' not found in definition. Valid keys: ${validKeys.map(s => s.key).join(', ')}`,
      });
    }

    // Verify there's a completed run to copy from
    const completedRun = await querySingle<{ id: string }>(
      "SELECT id FROM kdag.job_runs WHERE job_id = $1 AND status = 'completed' ORDER BY created_at DESC LIMIT 1",
      [id]
    );
    if (!completedRun) {
      return reply.status(400).send({ error: 'No completed run to rerun from' });
    }

    if (body.notify_session_id !== undefined) {
      await query(
        'UPDATE kdag.jobs SET notify_session_id = $1 WHERE id = $2',
        [body.notify_session_id, id],
      );
    }
    if (body.notify_os_banner !== undefined) {
      await query(
        'UPDATE kdag.jobs SET notify_os_banner = $1 WHERE id = $2',
        [body.notify_os_banner === true, id],
      );
    }

    // Explicit request model wins; summary jobs fall back to summary.defaultModel.
    const model = body.model || (await resolveSummaryModelFallback(id)) || null;

    if (!hasPoolCapacity()) {
      if (!shouldQueue) {
        return reply.status(409).send({ error: 'Worker pool is full' });
      }
      const queueSize = await querySingle<{ count: string }>(
        "SELECT COUNT(*)::text AS count FROM kdag.job_queue",
        []
      );
      if (parseInt(queueSize!.count, 10) >= 20) {
        return reply.status(429).send({ error: 'Queue is full (max 20)' });
      }
      const run = await querySingle<{ id: string }>(
        `INSERT INTO kdag.job_runs (job_id, status, model)
         VALUES ($1, 'queued', $2)
         RETURNING id`,
        [id, model]
      );
      await query(
        `INSERT INTO kdag.job_queue (job_id, run_id, step_timeout_ms, batch_delay_ms, from_step, from_batch)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [id, run!.id, body.step_timeout_ms || null, body.batch_delay_ms || null, body.from_step, body.from_batch ?? null]
      );
      const posResult = await querySingle<{ position: string }>(
        "SELECT COUNT(*)::text AS position FROM kdag.job_queue WHERE created_at <= (SELECT created_at FROM kdag.job_queue WHERE run_id = $1)",
        [run!.id]
      );
      const position = parseInt(posResult!.position, 10);
      log.info({ jobId: id, runId: run!.id, fromStep: body.from_step, position }, 'Rerun queued');
      return reply.status(202).send({ status: 'queued', job_id: id, run_id: run!.id, from_step: body.from_step, position });
    }

    // Start rerun in the background
    rerunJobFromStep(id, body.from_step, { model: model || undefined, stepTimeoutMs: body.step_timeout_ms, batchDelayMs: body.batch_delay_ms, fromBatch: body.from_batch }).catch(err => {
      log.error({ jobId: id, fromStep: body.from_step, err: err.message }, 'Unhandled job rerun error');
    });

    return reply.status(202).send({ status: 'started', job_id: id, from_step: body.from_step });
  });

  /**
   * DELETE /api/prompt/jobs/:id - Delete a job (cascades to runs, inputs, outputs, steps)
   */
  fastify.delete('/jobs/:id', async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply
  ) => {
    const { id } = request.params;

    const job = await querySingle<{ id: string }>(
      'SELECT id FROM kdag.jobs WHERE id = $1',
      [id]
    );

    if (!job) {
      return reply.status(404).send({ error: 'Job not found' });
    }

    // Check no running or queued runs
    const activeRun = await querySingle<{ id: string; status: string }>(
      "SELECT id, status FROM kdag.job_runs WHERE job_id = $1 AND status IN ('running', 'queued') LIMIT 1",
      [id]
    );
    if (activeRun) {
      return reply.status(400).send({ error: `Cannot delete a job with a ${activeRun.status} execution` });
    }

    await query('DELETE FROM kdag.jobs WHERE id = $1', [id]);

    return reply.status(204).send();
  });

  /**
   * POST /api/kdag/jobs/bulk-delete - Delete multiple jobs (skips those with active runs)
   */
  fastify.post('/jobs/bulk-delete', async (
    request: FastifyRequest<{ Body: { job_ids: string[] } }>,
    reply: FastifyReply
  ) => {
    const { job_ids } = request.body || {};

    if (!Array.isArray(job_ids) || job_ids.length === 0) {
      return reply.status(400).send({ error: 'job_ids array is required' });
    }

    if (job_ids.length > 100) {
      return reply.status(400).send({ error: 'Cannot delete more than 100 jobs at once' });
    }

    // Find jobs with active runs to exclude
    const activeRows = await query<{ job_id: string }>(
      `SELECT DISTINCT job_id FROM kdag.job_runs
       WHERE job_id = ANY($1) AND status IN ('running', 'queued')`,
      [job_ids]
    );
    const activeJobIds = new Set(activeRows.map((r) => r.job_id));
    const deletableIds = job_ids.filter((id) => !activeJobIds.has(id));

    if (deletableIds.length === 0) {
      return reply.status(200).send({ deleted: 0, skipped: job_ids.length });
    }

    const deleted = await query<{ id: string }>(
      'DELETE FROM kdag.jobs WHERE id = ANY($1) RETURNING id',
      [deletableIds]
    );

    return reply.status(200).send({
      deleted: deleted.length,
      skipped: activeJobIds.size,
    });
  });

  /**
   * POST /api/kdag/jobs/bulk-delete-by-filter - Delete every job matching the
   * given filters in one call. Mirrors GET /jobs filter semantics (status,
   * project, job_type, definition_key). Jobs with running/queued runs are
   * always skipped. No 100-job cap.
   */
  fastify.post('/jobs/bulk-delete-by-filter', async (
    request: FastifyRequest<{ Body: {
      status?: string;
      project?: string;
      job_type?: string;
      definition_key?: string;
    } }>,
    reply: FastifyReply
  ) => {
    const { status, project, job_type, definition_key } = request.body || {};

    if (!status && !project && !job_type && !definition_key) {
      return reply.status(400).send({
        error: 'At least one filter (status, project, job_type, definition_key) is required',
      });
    }

    const conditions: string[] = [];
    const params: any[] = [];
    let paramIndex = 1;

    if (status) {
      const statuses = status.split(',').map(s => s.trim()).filter(Boolean);
      if (statuses.length === 1) {
        const s = statuses[0];
        if (s === 'active') {
          conditions.push(`lr.status = 'running'`);
        } else if (s === 'pending') {
          conditions.push(`(lr.status = 'pending' OR lr.status IS NULL)`);
        } else {
          conditions.push(`lr.status = $${paramIndex++}`);
          params.push(s);
        }
      } else {
        const dbStatuses = statuses.map(s => s === 'active' ? 'running' : s);
        const hasPending = statuses.includes('pending');
        const nonPending = dbStatuses.filter(s => s !== 'pending');
        const parts: string[] = [];
        if (nonPending.length > 0) {
          parts.push(`lr.status = ANY($${paramIndex++})`);
          params.push(nonPending);
        }
        if (hasPending) {
          parts.push(`lr.status = 'pending'`);
          parts.push(`lr.status IS NULL`);
        }
        conditions.push(`(${parts.join(' OR ')})`);
      }
    }
    if (project) {
      conditions.push(`(p.handle = $${paramIndex} OR p.name = $${paramIndex})`);
      params.push(project);
      paramIndex++;
    }
    if (job_type) {
      conditions.push(`jt.key = $${paramIndex++}`);
      params.push(job_type);
    }
    if (definition_key) {
      const defKeys = definition_key.split(',').map(k => k.trim()).filter(Boolean);
      if (defKeys.length === 1) {
        conditions.push(`jd.key = $${paramIndex++}`);
        params.push(defKeys[0]);
      } else if (defKeys.length > 1) {
        conditions.push(`jd.key = ANY($${paramIndex++})`);
        params.push(defKeys);
      }
    }

    const whereClause = `WHERE ${conditions.join(' AND ')}`;

    // Match the GET /jobs subquery shape so semantics line up exactly.
    const matchedSql = `
      SELECT j.id, lr.status as run_status
      FROM kdag.jobs j
      JOIN kdag.job_types jt ON jt.id = j.job_type_id
      LEFT JOIN projects p ON p.id = j.project_id
      LEFT JOIN kdag.job_definitions jd ON jd.id = j.definition_id
      LEFT JOIN LATERAL (
        SELECT status FROM kdag.job_runs WHERE job_id = j.id ORDER BY created_at DESC LIMIT 1
      ) lr ON true
      ${whereClause}
    `;

    const matched = await query<{ id: string; run_status: string | null }>(matchedSql, params);
    const totalMatched = matched.length;

    if (totalMatched === 0) {
      return reply.status(200).send({ deleted: 0, skipped: 0, total_matched: 0 });
    }

    // Exclude jobs with an active run (latest-run filter above is best-effort —
    // a job could have a running run that isn't latest, so re-check explicitly).
    const matchedIds = matched.map((m) => m.id);
    const activeRows = await query<{ job_id: string }>(
      `SELECT DISTINCT job_id FROM kdag.job_runs
       WHERE job_id = ANY($1) AND status IN ('running', 'queued')`,
      [matchedIds]
    );
    const activeJobIds = new Set(activeRows.map((r) => r.job_id));
    const deletableIds = matchedIds.filter((id) => !activeJobIds.has(id));

    if (deletableIds.length === 0) {
      return reply.status(200).send({
        deleted: 0,
        skipped: totalMatched,
        total_matched: totalMatched,
      });
    }

    const deleted = await query<{ id: string }>(
      'DELETE FROM kdag.jobs WHERE id = ANY($1) RETURNING id',
      [deletableIds]
    );

    return reply.status(200).send({
      deleted: deleted.length,
      skipped: totalMatched - deleted.length,
      total_matched: totalMatched,
    });
  });

  /**
   * GET /api/kdag/job/:id/steps/:stepKey - Get step results by definition step key
   */
  fastify.get('/job/:id/steps/:stepKey', async (
    request: FastifyRequest<{ Params: { id: string; stepKey: string } }>,
    reply: FastifyReply
  ) => {
    const { id, stepKey } = request.params;

    // Verify job exists and get its definition
    const job = await querySingle<{ id: string; definition_id: string | null }>(
      'SELECT id, definition_id FROM kdag.jobs WHERE id = $1',
      [id]
    );
    if (!job) {
      return reply.status(404).send({ error: 'Job not found' });
    }
    if (!job.definition_id) {
      return reply.status(400).send({ error: 'Job has no definition' });
    }

    // Look up the definition step index by key
    const defStep = await querySingle<{ step_index: number; key: string; name: string; step_type: string }>(
      `SELECT step_index, key, name, step_type
       FROM kdag.job_definition_steps
       WHERE definition_id = $1 AND key = $2`,
      [job.definition_id, stepKey]
    );
    if (!defStep) {
      return reply.status(404).send({ error: `Step key '${stepKey}' not found in definition` });
    }

    // Get the latest run
    const latestRun = await querySingle<{ id: string; status: string }>(
      `SELECT id, status FROM kdag.job_runs
       WHERE job_id = $1
       ORDER BY created_at DESC LIMIT 1`,
      [id]
    );
    if (!latestRun) {
      return reply.status(404).send({ error: 'No runs found for this job' });
    }

    // Get all step records at this definition_step_index (handles map_reduce sub-steps)
    const steps = await query<any>(
      `SELECT id, definition_step_index, step_index, step_type, status,
              input_chars, input_text, output_text, duration_ms, metadata, created_at
       FROM kdag.job_steps
       WHERE job_run_id = $1 AND definition_step_index = $2
       ORDER BY step_index`,
      [latestRun.id, defStep.step_index]
    );

    return {
      step_key: defStep.key,
      step_name: defStep.name,
      step_type: defStep.step_type,
      run_id: latestRun.id,
      run_status: latestRun.status,
      records: steps.map((s: any) => ({
        id: s.id,
        step_index: s.step_index,
        step_type: s.step_type,
        status: s.status,
        input_chars: s.input_chars,
        input_text: s.input_text,
        output_text: s.output_text,
        duration_ms: s.duration_ms,
        metadata: s.metadata,
        created_at: s.created_at,
      })),
    };
  });

  /**
   * GET /api/kdag/queue - Get current queue state
   */
  fastify.get('/queue', async () => {
    return getQueueState();
  });

  /**
   * GET /api/kdag/backends - List available kdag backends with model suggestions.
   * Availability is probed once at startup and held for the life of the process
   * (the Codex model probe is slow). Pass ?refresh=true to force a re-probe,
   * e.g. after installing a CLI without restarting the API.
   */
  fastify.get<{ Querystring: { refresh?: string } }>('/backends', async (request, reply) => {
    const force = request.query.refresh === 'true' || request.query.refresh === '1';
    const backends = await checkBackendAvailability(force);
    return reply.send({ backends });
  });

  /**
   * GET /api/kdag/errors - List recent job errors from Redis cache
   */
  fastify.get('/errors', async (
    request: FastifyRequest<{ Querystring: { limit?: string; job_id?: string; definition_key?: string } }>,
    reply: FastifyReply
  ) => {
    const limit = Math.min(parseInt(request.query.limit || '20', 10) || 20, 100);
    const errors = await getJobErrors({
      limit,
      jobId: request.query.job_id,
      definitionKey: request.query.definition_key,
    });
    return reply.send({ errors, count: errors.length });
  });

  /**
   * DELETE /api/kdag/errors - Clear all cached job errors
   */
  fastify.delete('/errors', async (_request, reply) => {
    const cleared = await clearJobErrors();
    return reply.send({ cleared });
  });
}
