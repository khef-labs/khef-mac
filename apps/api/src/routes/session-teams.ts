import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import {
  listTeams,
  getTeam,
  getTeamMembers,
  createTeam,
  updateTeam,
  deleteTeam,
  addMembers,
  removeMember,
  reorderMembers,
  broadcastToTeam,
  UnknownSessionTeamProjectError,
} from '../services/session-teams';
import { deliverLiveMessage } from '../services/live-messages';
import { listCollectionHomes } from '../services/collection-space';

export default async function sessionTeamRoutes(fastify: FastifyInstance) {
  // GET /api/session-teams
  fastify.get('/', async (
    request: FastifyRequest<{ Querystring: { project?: string } }>,
    _reply: FastifyReply
  ) => {
    const teams = await listTeams(request.query.project);
    return { teams };
  });

  // POST /api/session-teams
  fastify.post('/', async (
    request: FastifyRequest<{ Body: { name: string; description?: string; project?: string; projects?: string[] } }>,
    reply: FastifyReply
  ) => {
    const { name, description, project, projects } = request.body ?? {};
    if (!name) return reply.status(400).send({ error: 'name is required' });
    const refs = projects ?? (project ? [project] : []);
    if (!Array.isArray(refs) || refs.some(ref => typeof ref !== 'string')) {
      return reply.status(400).send({ error: 'projects must be an array of project handles or UUIDs' });
    }

    try {
      const team = await createTeam(name, description, refs);
      return reply.status(201).send({ team });
    } catch (error) {
      if (error instanceof UnknownSessionTeamProjectError) return reply.status(400).send({ error: error.message });
      throw error;
    }
  });

  // GET /api/session-teams/:id
  fastify.get('/:id', async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply
  ) => {
    const team = await getTeam(request.params.id);
    if (!team) return reply.status(404).send({ error: 'Team not found' });

    const members = await getTeamMembers(request.params.id);
    return { team, members, ...(await listCollectionHomes({ teamId: request.params.id })) };
  });

  // PATCH /api/session-teams/:id
  fastify.patch('/:id', async (
    request: FastifyRequest<{ Params: { id: string }; Body: { name?: string; description?: string; project?: string; projects?: string[]; lead_session_id?: string | null } }>,
    reply: FastifyReply
  ) => {
    const body = request.body ?? {};
    if (body.lead_session_id != null && (typeof body.lead_session_id !== 'string' || !body.lead_session_id.trim())) {
      return reply.status(400).send({ error: 'lead_session_id must be a session ID or null' });
    }
    const refs = body.projects ?? (body.project !== undefined ? (body.project ? [body.project] : []) : undefined);
    if (refs !== undefined && (!Array.isArray(refs) || refs.some(ref => typeof ref !== 'string'))) {
      return reply.status(400).send({ error: 'projects must be an array of project handles or UUIDs' });
    }
    try {
      const team = await updateTeam(request.params.id, { name: body.name, description: body.description, projects: refs, lead_session_id: body.lead_session_id });
      if (!team) return reply.status(404).send({ error: 'Team not found' });
      return { team };
    } catch (error) {
      if ((error as { constraint?: string }).constraint === 'session_team_lead_membership_fk') {
        return reply.status(409).send({ error: 'The team lead must be a member of this team' });
      }
      if (error instanceof UnknownSessionTeamProjectError) return reply.status(400).send({ error: error.message });
      throw error;
    }
  });

  // DELETE /api/session-teams/:id
  fastify.delete('/:id', async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply
  ) => {
    try { await deleteTeam(request.params.id); }
    catch (error: any) {
      if (error.constraint === 'collections_team_id_fkey') return reply.code(409).send({ error: 'This team owns collections. Remove those collections explicitly before deleting the team; their memories will remain.' });
      throw error;
    }
    return reply.status(204).send();
  });

  // POST /api/session-teams/:id/members
  fastify.post('/:id/members', async (
    request: FastifyRequest<{ Params: { id: string }; Body: { session_ids: string[] } }>,
    reply: FastifyReply
  ) => {
    const { session_ids } = request.body ?? {};
    if (!session_ids?.length) return reply.status(400).send({ error: 'session_ids is required' });

    const team = await getTeam(request.params.id);
    if (!team) return reply.status(404).send({ error: 'Team not found' });

    const added = await addMembers(request.params.id, session_ids);
    return reply.status(201).send({ added });
  });

  // PATCH /api/session-teams/:id/reorder
  fastify.patch('/:id/reorder', async (
    request: FastifyRequest<{ Params: { id: string }; Body: { session_ids: string[] } }>,
    reply: FastifyReply
  ) => {
    const { session_ids } = request.body ?? {};
    if (!session_ids?.length) return reply.status(400).send({ error: 'session_ids is required' });

    const team = await getTeam(request.params.id);
    if (!team) return reply.status(404).send({ error: 'Team not found' });

    await reorderMembers(request.params.id, session_ids);
    return { reordered: true };
  });

  // DELETE /api/session-teams/:id/members/:sessionId
  fastify.delete('/:id/members/:sessionId', async (
    request: FastifyRequest<{ Params: { id: string; sessionId: string } }>,
    reply: FastifyReply
  ) => {
    await removeMember(request.params.id, request.params.sessionId);
    return reply.status(204).send();
  });

  // POST /api/session-teams/:id/broadcast
  fastify.post('/:id/broadcast', async (
    request: FastifyRequest<{
      Params: { id: string };
      Body: { content: string; from_session_id?: string }
    }>,
    reply: FastifyReply
  ) => {
    const { content, from_session_id } = request.body ?? {};
    if (!content) return reply.status(400).send({ error: 'content is required' });

    const fromId = from_session_id || 'khef-ui';
    const recipientIds = await broadcastToTeam(request.params.id, fromId, content);

    if (recipientIds.length === 0) {
      return { messages: [], recipients: 0 };
    }

    const results = await Promise.all(
      recipientIds.map(toId => deliverLiveMessage(fromId, toId, content, { senderLabel: `Team broadcast from ${fromId}` }))
    );
    const messages = results.map(result => result.message);

    return reply.status(201).send({ messages, recipients: messages.length });
  });
}
