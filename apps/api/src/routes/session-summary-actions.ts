import type { FastifyInstance } from 'fastify';
import { compactSummaryService } from '../services/compact-summary';
import { SessionSummaryActionService, SummaryActionError } from '../services/session-summary-action';

export type SummaryActionAvailability =
  | { available: true; mode: 'incremental' | 'full'; reason: null }
  | { available: false; mode: null; reason: string };

const validRequest = (id: string, assistant?: string) =>
  !!id && id.length <= 200 && !/[\x00-\x1f\x7f/\\]/.test(id) && ['claude-code', 'codex-cli'].includes(assistant ?? '');

/** Reuse the same job creation, model defaults, queueing, and snapshot attribution as the job UI. */
export function registerSessionSummaryActions(fastify: FastifyInstance) {
  // Update the existing summary when there is one; a full run only creates the
  // first summary. The incremental dry run applies the job's own rules,
  // including named-identity summaries and incomplete-snapshot fallback.
  async function availability(sessionId: string, assistant: string): Promise<SummaryActionAvailability> {
    const plan = await fastify.inject({
      method: 'POST', url: '/api/kdag/job/plan',
      payload: { job_type: 'session_summary', session_id: sessionId, assistant_handle: assistant, mode: 'incremental' },
    });
    if (plan.statusCode < 400) return { available: true, mode: 'incremental', reason: null };
    const body = plan.json();
    if (body.code === 'no_existing_summary') return { available: true, mode: 'full', reason: null };
    if (body.code === 'no_new_content') return { available: false, mode: null, reason: 'No new session content since the last summary.' };
    throw new SummaryActionError(body.error || 'Could not check the session summary.', plan.statusCode);
  }

  const service = new SessionSummaryActionService({
    async summarize(sessionId, assistant) {
      const next = await availability(sessionId, assistant);
      if (!next.available) throw new SummaryActionError(next.reason, 400);
      const created = await fastify.inject({
        method: 'POST', url: '/api/kdag/job',
        payload: { job_type: 'session_summary', session_id: sessionId, assistant_handle: assistant, mode: next.mode },
      });
      if (created.statusCode >= 400) throw new SummaryActionError(created.json().error || 'Could not create summary job.', created.statusCode);
      const jobId = created.json().job.id as string;
      const started = await fastify.inject({ method: 'POST', url: '/api/kdag/job/' + jobId + '/run', payload: {} });
      if (started.statusCode >= 400) throw new SummaryActionError(started.json().error || 'Could not start summary job.', started.statusCode);
      return { jobId, queued: started.json().status === 'queued' };
    },
    async job(jobId) {
      const response = await fastify.inject({ method: 'GET', url: '/api/kdag/job/' + jobId });
      if (response.statusCode >= 400) throw new Error('Could not check the summary job. Check its status before retrying.');
      const run = response.json().runs?.[0];
      return { status: run?.status ?? 'pending', snapshotId: run?.summary_snapshot_id, error: run?.error };
    },
    compactStatus: id => compactSummaryService.status(id),
    compact: (id, snapshotId) => compactSummaryService.start(id, snapshotId),
  });
  fastify.get('/summary-actions', async () => ({ actions: service.list() }));
  fastify.get<{ Params: { id: string }; Querystring: { assistant_handle?: string } }>(
    '/:id/summary-action/availability', async (request, reply) => {
      const id = request.params.id;
      const assistant = request.query.assistant_handle;
      if (!validRequest(id, assistant)) return reply.code(400).send({ error: 'Valid session and assistant are required.' });
      try {
        return await availability(id, assistant!);
      } catch (error) {
        if (error instanceof SummaryActionError) return reply.code(error.statusCode).send({ error: error.message });
        throw error;
      }
    },
  );
  fastify.post<{ Params: { id: string }; Body: { assistant_handle?: string; compact?: boolean } }>(
    '/:id/summary-action', async (request, reply) => {
      const id = request.params.id;
      const { assistant_handle: assistant, compact } = request.body ?? {};
      if (!validRequest(id, assistant) || typeof compact !== 'boolean') {
        return reply.code(400).send({ error: 'Valid session, assistant, and compact flag are required.' });
      }
      try {
        return reply.code(202).send({ action: await service.start(id, assistant!, compact) });
      } catch (error) {
        if (error instanceof SummaryActionError) return reply.code(error.statusCode).send({ error: error.message });
        throw error;
      }
    },
  );
  fastify.addHook('onClose', async () => service.dispose());
}
