import { FastifyPluginAsync } from 'fastify';
import {
  getAgentContextStatus,
  readUserGlossary,
  writeUserGlossary,
} from '../services/agent-context';

const agentContextRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/glossary', async () => readUserGlossary());

  fastify.put<{ Body: { content?: unknown } }>('/glossary', async (request, reply) => {
    const { content } = request.body || {};
    if (typeof content !== 'string') {
      return reply.code(400).send({ error: 'Glossary content must be a string' });
    }

    return writeUserGlossary(content);
  });

  fastify.get('/status', async () => getAgentContextStatus());
};

export default agentContextRoutes;
