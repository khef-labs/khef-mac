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
