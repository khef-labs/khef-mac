import type { FastifyInstance } from 'fastify';
import {
  deleteLibraryPages,
  undoLibraryDelete,
} from '../services/browser-tab-library';

export function registerLibraryActions(app: FastifyInstance) {
  app.post<{ Body: { machine: string; page_ids: string[] } }>(
    '/library/delete',
    async (req, reply) => {
      try {
        return await deleteLibraryPages(req.body?.machine, req.body?.page_ids);
      } catch (error) {
        return reply.code(409).send({ error: (error as Error).message });
      }
    },
  );
  app.post<{ Body: { machine: string; undo_token: string } }>(
    '/library/undo',
    async (req, reply) => {
      try {
        return await undoLibraryDelete(req.body?.machine, req.body?.undo_token);
      } catch (error) {
        return reply.code(409).send({ error: (error as Error).message });
      }
    },
  );
}
