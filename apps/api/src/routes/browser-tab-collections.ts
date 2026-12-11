import { hostname } from 'node:os';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { deleteTopic } from '../services/browser-tab-catalog';
import {
  collectionPages,
  moveCollectionItem,
  placePages,
  saveCollection,
  type MoveItem,
} from '../services/browser-tab-collections';

async function respond(reply: FastifyReply, work: () => Promise<unknown>) {
  try {
    return await work();
  } catch (error) {
    const pg = error as Error & { code?: string };
    const message =
      pg.code === '23505'
        ? 'A collection with this name already exists here.'
        : pg.code === '23514'
          ? 'A folder cannot be placed inside itself or a descendant.'
          : pg.code === '23503'
            ? 'A selected page or folder no longer exists.'
            : pg.message;
    return reply.code(409).send({ error: message });
  }
}

export async function collectionRoutes(app: FastifyInstance) {
  app.get<{ Params: { id: string }; Querystring: { machine?: string } }>(
    '/collections/:id/pages',
    (req, reply) =>
      respond(reply, async () => ({
        pages: await collectionPages(
          req.params.id,
          req.query.machine || hostname(),
        ),
      })),
  );
  app.post<{ Body: { name: string; parent_id: string | null; id?: string } }>(
    '/collections',
    (req, reply) =>
      respond(reply, () =>
        saveCollection(req.body.name, req.body.parent_id, req.body.id),
      ),
  );
  app.delete<{ Params: { id: string } }>('/collections/:id', (req, reply) =>
    respond(reply, () => deleteTopic(req.params.id)),
  );
  for (const action of ['place', 'remove']) {
    app.post<{
      Body: { collection_id: string; page_ids: string[]; undo_token?: string };
    }>('/collections/' + action, (req, reply) =>
      respond(reply, () =>
        placePages(
          req.body.collection_id,
          req.body.page_ids,
          action === 'remove',
          req.body.undo_token,
        ),
      ),
    );
  }
  app.post<{ Body: MoveItem }>('/collections/move', (req, reply) =>
    respond(reply, () => moveCollectionItem(req.body)),
  );
}
