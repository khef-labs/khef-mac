import type { FastifyPluginAsync } from 'fastify';
import { compactSummaryService, CompactSummaryError } from '../services/compact-summary';
import { registerSessionSummaryActions } from './session-summary-actions';
import { isUuid } from '../utils/uuid';

const compactSummaryRoutes: FastifyPluginAsync = async fastify => {
  registerSessionSummaryActions(fastify);
  const validSessionId = (id: string) => id.length > 0 && id.length <= 200 && !/[\x00-\x1f\x7f/\\]/.test(id);
  fastify.get<{ Params: { id: string } }>('/:id/compact-summary', async (request, reply) => {
    if (!validSessionId(request.params.id)) return reply.code(400).send({ error: 'Invalid session ID.' });
    return compactSummaryService.status(request.params.id);
  });

  fastify.post<{ Params: { id: string }; Body: { snapshot_id?: string } }>(
    '/:id/compact-summary', async (request, reply) => {
      if (!validSessionId(request.params.id) || typeof request.body?.snapshot_id !== 'string' || !isUuid(request.body.snapshot_id)) {
        return reply.code(400).send({ error: 'Valid session and snapshot IDs are required.' });
      }
      try {
        const operation = await compactSummaryService.start(request.params.id, request.body.snapshot_id!);
        return reply.code(202).send({ operation });
      } catch (error) {
        if (error instanceof CompactSummaryError) return reply.code(error.statusCode).send({ error: error.message });
        throw error;
      }
    },
  );
  fastify.addHook('onClose', async () => { compactSummaryService.dispose(); });
};

export default compactSummaryRoutes;
