import { querySingle } from '../db/client';
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  ActivePreviousHolderError,
  SessionIdentityNotFoundError,
  SessionIdentityValidationError,
  assumeSessionIdentity,
  getSessionIdentityByName,
  getSessionIdentityForSession,
} from '../services/session-identities';

function sendIdentityError(reply: FastifyReply, err: unknown) {
  if (
    err instanceof SessionIdentityValidationError ||
    err instanceof SessionIdentityNotFoundError
  ) {
    return reply.status(err.statusCode).send({ error: err.message });
  }
  if (err instanceof ActivePreviousHolderError) {
    return reply.status(err.statusCode).send({
      error: err.message,
      code: 'active_previous_holder',
      previous_holder: err.previousHolder,
    });
  }
  throw err;
}

export default async function sessionIdentityRoutes(fastify: FastifyInstance) {
  fastify.get('/resolve/for-resume', async (
    request: FastifyRequest<{ Querystring: { nickname: string; assistant: string } }>,
    reply: FastifyReply
  ) => {
    const { nickname, assistant } = request.query;
    if (!nickname?.trim() || !assistant) return reply.status(400).send({ error: 'nickname and assistant required' });
    const holder = await querySingle<{ id: string }>(
      `SELECT s.id
         FROM sessions s
         JOIN assistants a ON a.id = s.assistant_id
         LEFT JOIN session_identities i ON i.normalized_name = LOWER($1)
        WHERE a.handle = $2 AND
              CASE WHEN i.id IS NULL THEN LOWER(s.nickname) = LOWER($1)
                   ELSE s.id = i.current_session_id END
        ORDER BY s.updated_at DESC NULLS LAST, s.id
        LIMIT 1`,
      [nickname.trim(), assistant]
    );
    return { session_id: holder?.id ?? null };
  });

  fastify.get('/by-session/:sessionId', async (
    request: FastifyRequest<{ Params: { sessionId: string } }>,
    reply: FastifyReply
  ) => {
    const result = await getSessionIdentityForSession(request.params.sessionId);
    if (!result) return reply.status(404).send({ error: 'Identity not found for session' });
    return result;
  });

  fastify.get('/:name', async (
    request: FastifyRequest<{ Params: { name: string } }>,
    reply: FastifyReply
  ) => {
    try {
      const result = await getSessionIdentityByName(request.params.name);
      if (!result) return reply.status(404).send({ error: 'Identity not found' });
      return result;
    } catch (err) {
      return sendIdentityError(reply, err);
    }
  });

  fastify.post('/:name/assume', async (
    request: FastifyRequest<{
      Params: { name: string };
      Body: {
        session_id?: string;
        confirm_active_previous?: boolean;
      };
    }>,
    reply: FastifyReply
  ) => {
    try {
      const result = await assumeSessionIdentity(
        request.params.name,
        request.body?.session_id,
        { confirmActivePrevious: request.body?.confirm_active_previous === true }
      );
      return reply.status(200).send(result);
    } catch (err) {
      return sendIdentityError(reply, err);
    }
  });
}
