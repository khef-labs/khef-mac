import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { isRedisHealthy } from '../services/redis';
import { resolveSessionId, resolveSessionIds, findInactiveSession } from '../services/active-sessions';
import {
  checkLiveMessages,
  countLiveMessages,
  deleteLiveMessage,
  dismissLiveMessage,
  clearLiveMessages,
  deliverLiveMessage,
  listAllInboxes,
  redeliverLiveMessage,
} from '../services/live-messages';
import { getActiveSessionBySessionId } from '../services/active-sessions';

interface SendBody {
  from_session_id: string;
  content: string;
  from_nickname?: string;
}

interface CheckQuery {
  limit?: string;
  peek?: string;
}

const FULL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const APP_SENDERS = new Set(['khef-ui', 'khef:voice']);

export default async function liveMessageRoutes(fastify: FastifyInstance) {
  // Health check
  fastify.get('/health', async (_request, reply) => {
    const healthy = await isRedisHealthy();
    if (!healthy) {
      return reply.status(503).send({ status: 'unavailable', error: 'Redis not connected' });
    }
    return { status: 'ok' };
  });

  // GET /api/live-messages — overview of every pending inbox across all sessions.
  // Non-destructive (peek); enriches each inbox with the recipient's nickname
  // and whether it is currently active. Backs the UI live-message viewer.
  fastify.get('/', async (_request, reply) => {
    const healthy = await isRedisHealthy();
    if (!healthy) {
      return reply.status(503).send({ status: 'unavailable', error: 'Redis not connected' });
    }
    const inboxes = await listAllInboxes();
    // A session counts as active when its status is 'active' and it has
    // heartbeated recently. We intentionally do NOT gate on ended_at: a session
    // that ended and then resumed (/clear, /compact, resume) keeps a stale
    // ended_at while heartbeating again, which the active-sessions scanner
    // (status='active') treats as live. Matching that avoids a false "inactive".
    const ACTIVE_HEARTBEAT_WINDOW_MS = 5 * 60 * 1000;
    const now = Date.now();
    const enriched = await Promise.all(
      inboxes.map(async (box) => {
        const session = await getActiveSessionBySessionId(box.to_session_id);
        const lastSeen = session?.last_seen_at ? new Date(session.last_seen_at).getTime() : 0;
        const to_active = session?.status === 'active' && now - lastSeen < ACTIVE_HEARTBEAT_WINDOW_MS;
        return {
          ...box,
          to_nickname: session?.nickname ?? null,
          to_active,
          to_project_handle: session?.project_handle ?? null,
        };
      })
    );
    // Most-queued first so the stuck inboxes surface at the top.
    enriched.sort((a, b) => b.count - a.count);
    return { inboxes: enriched, total_inboxes: enriched.length };
  });

  // POST /api/live-messages/:sessionId — send a live message. Named identities
  // route to their current holder; legacy shared nicknames still broadcast.
  fastify.post('/:sessionId', async (
    request: FastifyRequest<{ Params: { sessionId: string }; Body: SendBody }>,
    reply: FastifyReply
  ) => {
    const resolvedToIds = await resolveSessionIds(request.params.sessionId);
    if (resolvedToIds.length === 0) {
      const inactiveId = await findInactiveSession(request.params.sessionId);
      if (inactiveId) {
        return reply.status(404).send({
          error: `Session "${request.params.sessionId}" is inactive. Use wake_session to wake it first, then send your message.`,
          inactive_session_id: inactiveId,
        });
      }
      return reply.status(404).send({ error: 'Session not found' });
    }
    const { from_session_id, content, from_nickname } = request.body ?? {};

    if (!from_session_id || !content) {
      return reply.status(400).send({ error: 'from_session_id and content are required' });
    }
    if (!FULL_UUID_RE.test(from_session_id) && !APP_SENDERS.has(from_session_id)) {
      return reply.status(400).send({
        error: 'from_session_id must be a full session UUID or a recognized Khef app sender; nicknames and partial UUIDs are not allowed for sender identity',
      });
    }

    // Sender identity must be exact. Resolving a nickname or prefix here can
    // attribute the message to a different active session with the same name.
    const resolvedFrom = from_session_id.toLowerCase();

    // Filter out self from recipients
    const recipients = resolvedToIds.filter(id => id !== resolvedFrom);
    if (recipients.length === 0) {
      return reply.status(400).send({ error: 'Cannot send a message to yourself' });
    }

    // Per-recipient delivery via the centralized helper so iTerm + daemon-PTY
    // + Redis fallbacks stay consistent across callers.
    const results = await Promise.all(
      recipients.map((toId) =>
        deliverLiveMessage(resolvedFrom, toId, content, { fromNickname: from_nickname })
      )
    );
    const messages = results.map((r) => r.message);
    const deliveries = results.map((r) => ({
      to_session_id: r.message.to_session_id,
      message_id: r.message.id,
      delivered: r.delivered,
      queued: r.queued,
      delivery_method: r.delivery_method,
      delivery_error: r.delivery_error,
    }));

    return reply.status(201).send({
      messages,
      deliveries,
      recipients: messages.length,
    });
  });

  // GET /api/live-messages/:sessionId — check live messages (destructive read by default)
  fastify.get('/:sessionId', async (
    request: FastifyRequest<{ Params: { sessionId: string }; Querystring: CheckQuery }>,
    reply: FastifyReply
  ) => {
    const resolvedId = await resolveSessionId(request.params.sessionId);
    if (!resolvedId) {
      return reply.status(404).send({ error: 'Session not found' });
    }
    const limit = Math.min(parseInt(request.query.limit || '50', 10), 100);
    const peek = request.query.peek === 'true';

    const messages = await checkLiveMessages(resolvedId, { limit, peek });
    return { messages, count: messages.length };
  });

  // GET /api/live-messages/:sessionId/count — count pending live messages
  fastify.get('/:sessionId/count', async (
    request: FastifyRequest<{ Params: { sessionId: string } }>,
    reply: FastifyReply
  ) => {
    const resolvedId = await resolveSessionId(request.params.sessionId);
    if (!resolvedId) {
      return reply.status(404).send({ error: 'Session not found' });
    }
    const count = await countLiveMessages(resolvedId);
    return { count };
  });

  // DELETE /api/live-messages/:sessionId/messages/:messageId — recall a sent message
  fastify.delete('/:sessionId/messages/:messageId', async (
    request: FastifyRequest<{
      Params: { sessionId: string; messageId: string };
      Querystring: { from_session_id?: string };
    }>,
    reply: FastifyReply
  ) => {
    const resolvedTo = await resolveSessionId(request.params.sessionId);
    if (!resolvedTo) {
      return reply.status(404).send({ error: 'Session not found' });
    }

    const fromSessionId = request.query.from_session_id;
    if (!fromSessionId) {
      return reply.status(400).send({ error: 'from_session_id query param is required' });
    }

    const resolvedFrom = await resolveSessionId(fromSessionId) || fromSessionId;
    const result = await deleteLiveMessage(resolvedTo, request.params.messageId, resolvedFrom);

    if (!result.deleted) {
      return reply.status(404).send({ error: 'Message not found or not owned by sender' });
    }

    return { deleted: true, message: result.message };
  });

  // DELETE /api/live-messages/:sessionId/messages/:messageId/dismiss — remove
  // a queued message from the recipient inbox. Unlike the sender-owned recall
  // route above, this is the viewer/admin dismissal path and intentionally
  // does not require pretending to be the original sender.
  fastify.delete('/:sessionId/messages/:messageId/dismiss', async (
    request: FastifyRequest<{ Params: { sessionId: string; messageId: string } }>,
    reply: FastifyReply
  ) => {
    const resolvedTo = await resolveSessionId(request.params.sessionId);
    if (!resolvedTo) {
      return reply.status(404).send({ error: 'Session not found' });
    }

    const result = await dismissLiveMessage(resolvedTo, request.params.messageId);
    if (!result.deleted) {
      return reply.status(404).send({ error: 'Message not found in inbox' });
    }

    return { deleted: true, message: result.message };
  });

  // POST /api/live-messages/:sessionId/messages/:messageId/redeliver — re-attempt
  // synchronous terminal delivery of a message already sitting in the inbox,
  // without creating a duplicate Redis record. Used by the UI viewer's Re-deliver.
  fastify.post('/:sessionId/messages/:messageId/redeliver', async (
    request: FastifyRequest<{ Params: { sessionId: string; messageId: string }; Body: { force?: boolean } }>,
    reply: FastifyReply
  ) => {
    const resolvedTo = await resolveSessionId(request.params.sessionId);
    if (!resolvedTo) {
      return reply.status(404).send({ error: 'Session not found' });
    }
    const result = await redeliverLiveMessage(resolvedTo, request.params.messageId,
      request.body?.force === true ? { forcePrompt: true } : undefined);
    if (!result.found) {
      return reply.status(404).send({ error: 'Message not found in inbox' });
    }
    return {
      delivered: result.delivered,
      queued: result.queued,
      delivery_method: result.delivery_method,
      delivery_error: result.delivery_error,
      message: result.message,
    };
  });

  // DELETE /api/live-messages/:sessionId — clear all live messages
  fastify.delete('/:sessionId', async (
    request: FastifyRequest<{ Params: { sessionId: string } }>,
    reply: FastifyReply
  ) => {
    const resolvedId = await resolveSessionId(request.params.sessionId);
    if (!resolvedId) {
      return reply.status(404).send({ error: 'Session not found' });
    }
    const cleared = await clearLiveMessages(resolvedId);
    return { cleared };
  });
}
