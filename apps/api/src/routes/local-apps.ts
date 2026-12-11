import type { FastifyInstance, FastifyRequest } from 'fastify';
import { randomBytes, timingSafeEqual } from 'crypto';
import { readFile } from 'fs/promises';
import path from 'path';
import { LocalApps, localApps, type Definition } from '../services/local-apps';
import { resolveSessionIds } from '../services/active-sessions';
import { deliverLiveMessage } from '../services/live-messages';

export default async function localAppRoutes(fastify: FastifyInstance, options: { manager?: LocalApps }) {
  const manager = options.manager || localApps;
  const logLinks = new Map<string, { id: string; expires: number }>();
  fastify.addHook('onRequest', async (request, reply) => {
    const bind = process.env.HOST || '127.0.0.1';
    if (!['127.0.0.1', 'localhost', '::1'].includes(bind)) return reply.code(403).send({ error: 'Local apps require a loopback API bind' });
    let host: URL;
    try { host = new URL(`http://${request.headers.host}`); } catch { return reply.code(403).send({ error: 'Invalid host' }); }
    if (!['localhost', '127.0.0.1', '[::1]'].includes(host.hostname)) return reply.code(403).send({ error: 'Invalid host' });
    // Browser navigation cannot supply the custom header. A short-lived,
    // single-use capability authorizes only this read-only text response.
    if (request.method === 'GET' && (/^\/api\/local-apps\/logs\/[a-f0-9]{64}(?:\?.*)?$/.test(request.raw.url || '') || /^\/api\/local-apps\/tokens\.css(?:\?.*)?$/.test(request.raw.url || ''))) return;
    const allowed = (process.env.CORS_ORIGINS || 'http://localhost:5174,http://localhost:5173').split(',').map(x => x.trim());
    const origin = request.headers.origin;
    const appMessage = /^\/api\/local-apps\/([a-z0-9-]+)\/message(?:\?.*)?$/.exec(request.raw.url || '');
    if (appMessage) {
      const supplied = request.headers.authorization?.startsWith('Bearer ') ? request.headers.authorization.slice(7) : '';
      if (origin || !manager.verifyAppToken(appMessage[1], supplied)) return reply.code(403).send({ error: 'Invalid app identity' });
      if (!String(request.headers['content-type'] || '').toLowerCase().startsWith('application/json')) return reply.code(415).send({ error: 'JSON required' });
      return;
    }
    if (!origin && request.headers.authorization?.startsWith('Bearer ')) {
      const supplied = request.headers.authorization.slice(7);
      const token = await manager.agentToken();
      if (/^[a-f0-9]{64}$/.test(supplied) && timingSafeEqual(Buffer.from(supplied), Buffer.from(token))) {
        if (!String(request.headers['content-type'] || '').toLowerCase().startsWith('application/json')) return reply.code(415).send({ error: 'JSON required' });
        return;
      }
      return reply.code(403).send({ error: 'Invalid local app token' });
    }
    if (!origin || !allowed.includes(origin) || request.headers['x-khef-local-apps'] !== '1') return reply.code(403).send({ error: 'Untrusted browser request' });
    if (request.method !== 'GET' && !String(request.headers['content-type'] || '').toLowerCase().startsWith('application/json')) return reply.code(415).send({ error: 'JSON required' });
  });
  fastify.post('/list', async (_request, reply) => {
    try { return await manager.list(); } catch (error) { return reply.code(500).send({ error: (error as Error).message }); }
  });
  fastify.post('/register', async (request: FastifyRequest<{ Body: { app: Definition; update?: boolean } }>, reply) => {
    try { return { app: await manager.register(request.body?.app, request.body?.update === true) }; }
    catch (error) { return reply.code(400).send({ error: (error as Error).message }); }
  });
  fastify.post('/:id/message', async (request: FastifyRequest<{ Params: { id: string }; Body: { to_session_id: string; content: string } }>, reply) => {
    const { to_session_id, content } = request.body || {};
    if (typeof to_session_id !== 'string' || !to_session_id || typeof content !== 'string' || !content.trim() || content.length > 20000) return reply.code(400).send({ error: 'Recipient and message content are required' });
    const recipients = await resolveSessionIds(to_session_id);
    if (!recipients.length) return reply.code(404).send({ error: 'Session not found' });
    const results = await Promise.all(recipients.map(id => deliverLiveMessage(`app:${request.params.id}`, id, content, { fromNickname: request.params.id })));
    return reply.code(201).send({ deliveries: results.map(result => ({ to_session_id: result.message.to_session_id, message_id: result.message.id, delivered: result.delivered, queued: result.queued })) });
  });
  fastify.get('/tokens.css', async (_request, reply) => {
    try {
      let css: string;
      try { css = await readFile(path.resolve(__dirname, '../assets/local-apps-tokens.css'), 'utf8'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; css = await readFile(path.resolve(__dirname, '../../../ui/src/styles/tokens.css'), 'utf8'); }
      return reply.header('Access-Control-Allow-Origin', '*').type('text/css; charset=utf-8').send(css);
    } catch { return reply.code(503).send({ error: 'Khef style tokens unavailable' }); }
  });
  fastify.get('/logs/:token', async (request: FastifyRequest<{ Params: { token: string } }>, reply) => {
    const token = request.params.token;
    const link = logLinks.get(token);
    logLinks.delete(token);
    if (!link || link.expires < Date.now()) return reply.code(404).send({ error: 'Log link expired' });
    try {
      const logs = await manager.readLogs(link.id);
      return reply.header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff').header('Content-Security-Policy', "default-src 'none'; sandbox").type('text/plain; charset=utf-8').send(logs);
    } catch { return reply.code(404).send({ error: 'App logs not available' }); }
  });
  fastify.post('/:id/:action', async (request: FastifyRequest<{ Params: { id: string; action: string } }>, reply) => {
    const { id, action } = request.params;
    if (action === 'log-link') {
      try {
        await manager.readLogs(id);
        for (const [key, value] of logLinks) if (value.expires < Date.now()) logLinks.delete(key);
        if (logLinks.size >= 100) return reply.code(429).send({ error: 'Too many log links' });
        const token = randomBytes(32).toString('hex');
        logLinks.set(token, { id, expires: Date.now() + 60000 });
        return { url: `/api/local-apps/logs/${token}` };
      } catch { return reply.code(404).send({ error: 'App logs not available' }); }
    }
    if (action !== 'start' && action !== 'stop' && action !== 'restart') return reply.code(404).send({ error: 'Unknown action' });
    try { return await manager.change(id, action); }
    catch (error) { return reply.code((error as Error).message === 'App not found' ? 404 : 409).send({ error: (error as Error).message }); }
  });
}
