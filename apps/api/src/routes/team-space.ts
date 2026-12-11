import type { FastifyPluginAsync } from 'fastify';
import { getClient, query } from '../db/client';
import {
  collectionSummary,
  listCollectionHomes,
} from '../services/collection-space';
import { isValidHandle } from '../utils/slugify';
import { getHiddenProjectHandles } from '../utils/hidden-projects';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const teamSpaceRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.addHook('preHandler', async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!uuid.test(id))
      return reply.code(400).send({ error: 'team id must be a UUID' });
    if (!(await query('SELECT id FROM session_teams WHERE id=$1', [id])).length)
      return reply.code(404).send({ error: 'Team not found' });
  });
  fastify.get<{
    Params: { id: string };
    Querystring: { q?: string; limit?: string; offset?: string };
  }>('/', async (request, reply) => {
    const limit = Number(request.query.limit ?? 100),
      offset = Number(request.query.offset ?? 0);
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      !Number.isInteger(offset) ||
      offset < 0
    )
      return reply.code(400).send({ error: 'Invalid pagination' });
    return listCollectionHomes({
      teamId: request.params.id,
      q: request.query.q,
      limit,
      offset,
    });
  });
  fastify.post<{ Params: { id: string }; Body: { collection_id: string } }>(
    '/links',
    async (request, reply) => {
      const collectionId = request.body?.collection_id;
      if (typeof collectionId !== 'string' || !uuid.test(collectionId))
        return reply.code(400).send({ error: 'collection_id must be a UUID' });
      if (!(await listCollectionHomes({ id: collectionId })).collections.length)
        return reply.code(404).send({ error: 'Collection not found' });
      try {
        await query(
          'INSERT INTO team_collection_links(team_id,collection_id) VALUES($1,$2)',
          [request.params.id, collectionId],
        );
        return reply.code(201).send({ linked: true });
      } catch (error: any) {
        if (
          error.code === '23505' ||
          error.constraint === 'team_collection_not_owner'
        )
          return reply.code(409).send({
            error: 'This collection is already linked or owned by the team',
          });
        if (error.code === '23503')
          return reply
            .code(404)
            .send({ error: 'Team or collection no longer exists' });
        throw error;
      }
    },
  );
  fastify.post<{
    Params: { id: string };
    Body: { name: string; handle: string; project_id?: string };
  }>('/collections', async (request, reply) => {
    const { name, handle, project_id } = request.body ?? {};
    if (
      typeof name !== 'string' ||
      !name.trim() ||
      name.length > 120 ||
      typeof handle !== 'string' ||
      !isValidHandle(handle) ||
      (project_id && !uuid.test(project_id))
    )
      return reply.code(400).send({
        error: 'A name, valid handle and optional project UUID are required',
      });
    if (
      project_id &&
      !(
        await query(
          'SELECT id FROM projects WHERE id=$1 AND NOT(handle=ANY($2::text[]))',
          [project_id, await getHiddenProjectHandles()],
        )
      ).length
    )
      return reply.code(404).send({ error: 'Project not found' });
    const client = await getClient();
    try {
      await client.query('BEGIN');
      const result = await client.query(
        `INSERT INTO collections(project_id,team_id,handle,name) VALUES($1,$2,$3,$4) RETURNING id`,
        [
          project_id ?? null,
          project_id ? null : request.params.id,
          handle,
          name.trim(),
        ],
      );
      const collectionId = result.rows[0].id;
      if (project_id)
        await client.query(
          'INSERT INTO team_collection_links(team_id,collection_id) VALUES($1,$2)',
          [request.params.id, collectionId],
        );
      const response = await client.query(
        `SELECT c.id,c.handle,c.name,c.description,c.project_id,c.team_id,c.parent_id,
        c.view_mode,c.created_at,c.updated_at,p.handle AS project_handle,p.name AS project_name,
        p.display_name AS project_display_name,t.name AS team_name,0 AS memory_count,
        CASE WHEN c.team_id=$2 THEN 'owned' ELSE 'linked' END AS relationship
        FROM collections c LEFT JOIN projects p ON p.id=c.project_id LEFT JOIN session_teams t ON t.id=c.team_id WHERE c.id=$1`,
        [collectionId, request.params.id],
      );
      const collection = collectionSummary(response.rows[0]);
      await client.query('COMMIT');
      return reply.code(201).send({ collection });
    } catch (error: any) {
      await client.query('ROLLBACK');
      if (error.code === '23505')
        return reply.code(409).send({
          error:
            'That handle already exists in this home. Choose another name or link the existing collection.',
        });
      if (error.code === '23503')
        return reply
          .code(409)
          .send({ error: 'The collection home no longer exists' });
      throw error;
    } finally {
      client.release();
    }
  });
  fastify.delete<{ Params: { id: string; collectionId: string } }>(
    '/links/:collectionId',
    async (request, reply) => {
      const { id, collectionId } = request.params;
      if (!uuid.test(collectionId))
        return reply.code(400).send({ error: 'collectionId must be a UUID' });
      const client = await getClient();
      try {
        await client.query('BEGIN');
        const collection = await client.query(
          'SELECT team_id FROM collections WHERE id=$1 FOR SHARE',
          [collectionId],
        );
        if (collection.rows[0]?.team_id === id) {
          await client.query('ROLLBACK');
          return reply.code(409).send({
            error:
              'The owning team cannot unlink its collection. The collection must keep its home.',
          });
        }
        const result = await client.query(
          'DELETE FROM team_collection_links WHERE team_id=$1 AND collection_id=$2 RETURNING collection_id',
          [id, collectionId],
        );
        await client.query('COMMIT');
        if (!result.rowCount)
          return reply.code(404).send({
            error:
              'No direct link found. Inherited collections follow their parent link.',
          });
        return reply.code(204).send();
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },
  );
};
export default teamSpaceRoutes;
