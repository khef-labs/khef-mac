import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import {
  createVoiceExchange,
  armVoiceExchange,
  claimVoiceExchange,
  peekVoiceReplies,
  ackVoiceReply,
  releaseExchange,
  getVoiceExchange,
  extractMarker,
  isCanonicalUuid,
  touchVoiceInstance,
  listLiveVoiceInstances,
  enqueueDirectVoiceReply,
  validateDirectVoiceContent,
  VoiceExchangeError,
} from '../services/voice-exchanges';
import { getActiveSessionBySessionId } from '../services/active-sessions';

/**
 * Voice exchange routes — the return channel for the native macOS Voice app.
 *
 * Deliberately separate from /api/live-messages: those routes resolve the
 * recipient against registered sessions and 404 on a miss, and the Voice app
 * has no session to resolve to. Never route Voice traffic through them.
 */
export default async function voiceRoutes(fastify: FastifyInstance) {
  // GET /api/voice/instances — live Voice app installs, newest poll first
  fastify.get('/instances', async () => {
    return { instances: await listLiveVoiceInstances() };
  });

  // POST /api/voice/exchanges — create an exchange and deliver the marked prompt
  fastify.post('/exchanges', async (
    request: FastifyRequest<{
      Body: {
        instance_id?: string;
        target_session_id?: string;
        content?: string;
        sender_label?: string;
        target_label?: string;
      };
    }>,
    reply: FastifyReply,
  ) => {
    const { instance_id, target_session_id, content, sender_label, target_label } = request.body ?? {};
    try {
      const result = await createVoiceExchange({
        instanceId: instance_id as string,
        targetSessionId: target_session_id as string,
        content: content as string,
        senderLabel: sender_label,
        targetLabel: target_label,
      });

      // Delivery failed: the prompt never reached the target, so it can never be
      // armed. Report it so the client stays out of its awaiting state.
      if (!result.delivered) {
        return reply.status(502).send({
          error: 'Voice prompt could not be delivered to the target session',
          delivery_error: result.delivery_error,
          delivered: false,
        });
      }

      return reply.status(201).send({ exchange: result.exchange, delivered: true });
    } catch (err) {
      if (err instanceof VoiceExchangeError) {
        return reply.status(err.statusCode).send({ error: err.message });
      }
      throw err;
    }
  });

  // POST /api/voice/exchanges/arm — called by the UserPromptSubmit hook
  fastify.post('/exchanges/arm', async (
    request: FastifyRequest<{ Body: { session_id?: string; prompt?: string } }>,
    reply: FastifyReply,
  ) => {
    const { session_id, prompt } = request.body ?? {};
    if (!session_id || typeof prompt !== 'string') {
      return reply.status(400).send({ error: 'session_id and prompt are required' });
    }

    // No marker means an ordinary prompt — the overwhelmingly common case.
    const exchangeId = extractMarker(prompt);
    if (!exchangeId) {
      return { armed: false };
    }

    const armed = await armVoiceExchange(exchangeId, session_id);
    return { armed: !!armed, exchange: armed ?? undefined };
  });

  // POST /api/voice/exchanges/complete — called by the Stop hook
  fastify.post('/exchanges/complete', async (
    request: FastifyRequest<{
      Body: { session_id?: string; last_assistant_message?: string };
    }>,
    reply: FastifyReply,
  ) => {
    const { session_id, last_assistant_message } = request.body ?? {};
    if (!session_id) {
      return reply.status(400).send({ error: 'session_id is required' });
    }
    if (!last_assistant_message?.trim()) {
      return { claimed: false };
    }

    // Returns null when this session has no armed exchange — an ordinary turn,
    // a duplicate Stop, or an already-claimed exchange. All are no-ops.
    // No target_label here by design: the Stop hook has no idea what the target
    // is called. The label is captured at creation and copied from the exchange.
    const replyRecord = await claimVoiceExchange(session_id, last_assistant_message);
    return { claimed: !!replyRecord, reply: replyRecord ?? undefined };
  });

  // GET /api/voice/replies/:instanceId — non-destructive peek
  fastify.get('/replies/:instanceId', async (
    request: FastifyRequest<{ Params: { instanceId: string }; Querystring: { limit?: string } }>,
    reply: FastifyReply,
  ) => {
    const { instanceId } = request.params;
    if (!isCanonicalUuid(instanceId)) {
      return reply.status(400).send({ error: 'instance_id must be a canonical lowercase UUID' });
    }
    const limit = Math.min(parseInt(request.query.limit || '20', 10), 100);
    // The app already performs this GET immediately and every 15 seconds. It is
    // the authoritative lease renewal; no extra Swift timer or endpoint exists.
    await touchVoiceInstance(instanceId);
    const replies = await peekVoiceReplies(instanceId, limit);
    return { replies, count: replies.length };
  });

  // POST /api/voice/replies/:instanceId — user-requested direct speech
  fastify.post('/replies/:instanceId', async (
    request: FastifyRequest<{
      Params: { instanceId: string };
      Body: { content?: string; source_session_id?: string };
    }>,
    reply: FastifyReply,
  ) => {
    const { instanceId } = request.params;
    const { content, source_session_id } = request.body ?? {};
    try {
      if (!source_session_id) {
        throw new VoiceExchangeError('source_session_id is required', 400);
      }
      // Route boundary validation happens before any session lookup; the
      // service repeats it so non-HTTP callers cannot bypass the contract.
      validateDirectVoiceContent(content);
      const source = await getActiveSessionBySessionId(source_session_id);
      if (!source) {
        throw new VoiceExchangeError('Source session is not registered', 404);
      }
      const sourceLabel = source.nickname || source.assistant_name || source.assistant_handle;
      const directReply = await enqueueDirectVoiceReply({
        instanceId,
        sourceSessionId: source_session_id,
        sourceLabel,
        content,
      });
      return reply.status(201).send({ reply: directReply });
    } catch (err) {
      if (err instanceof VoiceExchangeError) {
        return reply.status(err.statusCode).send({ error: err.message });
      }
      throw err;
    }
  });

  // DELETE /api/voice/replies/:instanceId/:replyId — ACK exactly one reply
  fastify.delete('/replies/:instanceId/:replyId', async (
    request: FastifyRequest<{ Params: { instanceId: string; replyId: string } }>,
    reply: FastifyReply,
  ) => {
    const { instanceId, replyId } = request.params;
    if (!isCanonicalUuid(instanceId)) {
      return reply.status(400).send({ error: 'instance_id must be a canonical lowercase UUID' });
    }
    // Validate before the lookup: an arbitrary id would otherwise trigger a full
    // inbox scan looking for something that can never match.
    if (!isCanonicalUuid(replyId)) {
      return reply.status(400).send({ error: 'reply_id must be a canonical lowercase UUID' });
    }
    const removed = await ackVoiceReply(instanceId, replyId);
    if (!removed) {
      return reply.status(404).send({ error: 'Reply not found' });
    }
    return reply.status(204).send();
  });

  // DELETE /api/voice/exchanges/:exchangeId — user-initiated cancel
  fastify.delete('/exchanges/:exchangeId', async (
    request: FastifyRequest<{ Params: { exchangeId: string } }>,
    reply: FastifyReply,
  ) => {
    if (!isCanonicalUuid(request.params.exchangeId)) {
      return reply.status(400).send({ error: 'exchange_id must be a canonical lowercase UUID' });
    }
    const released = await releaseExchange(request.params.exchangeId);
    if (!released) {
      return reply.status(404).send({ error: 'Exchange not found' });
    }
    return reply.status(204).send();
  });

  // GET /api/voice/exchanges/:exchangeId — status polling
  fastify.get('/exchanges/:exchangeId', async (
    request: FastifyRequest<{ Params: { exchangeId: string } }>,
    reply: FastifyReply,
  ) => {
    if (!isCanonicalUuid(request.params.exchangeId)) {
      return reply.status(400).send({ error: 'exchange_id must be a canonical lowercase UUID' });
    }
    const exchange = await getVoiceExchange(request.params.exchangeId);
    if (!exchange) {
      return reply.status(404).send({ error: 'Exchange not found' });
    }
    return { exchange };
  });
}
