import { hostname } from 'node:os';
import { registerLibraryActions } from './browser-tab-library';
import { collectionRoutes } from './browser-tab-collections';
import {
  latestTabs,
  listTopics,
  saveTopic,
  deleteTopic,
  pageMembership,
  searchTabs,
  topicPages,
  type SearchScope,
} from '../services/browser-tab-catalog';
import { query } from '../db/client';
import {
  libraryPages,
  libraryVersion,
  removeLibraryPage,
} from '../services/browser-tab-library';
import { machines } from '../services/browser-tab-store';
import type { FastifyInstance } from 'fastify';
import { captureTabs, readCaptures } from '../services/browser-tabs';
import { summarizeHistory } from '../services/browser-tab-history';

import { chromeParking } from '../services/chrome-parking';
import { parkingAction, parkingStatus } from '../services/browser-tab-parking';
import { openTabDedup } from '../services/browser-tab-dedup';
import { listSessions, sessionAction } from '../services/browser-tab-sessions';

export default async function browserTabRoutes(app: FastifyInstance) {
  app.get('/schedule', async () => ({
    schedule:
      (
        await query(`SELECT id,enabled,next_run_at,cron_expression,timezone FROM kdag.schedules
    WHERE kdag_job_request->>'definition_key'='capture-browser-tabs' ORDER BY enabled DESC,next_run_at LIMIT 1`)
      )[0] || null,
  }));
  app.addHook('onRequest', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return;
    const allowed = (
      process.env.CORS_ORIGINS || 'http://localhost:5174,http://localhost:5173'
    )
      .split(',')
      .map((s) => s.trim());
    if (
      !['localhost', '127.0.0.1', '[::1]'].includes(req.hostname) ||
      !['localhost', '127.0.0.1', '::1'].includes(
        process.env.HOST || '127.0.0.1',
      ) ||
      !allowed.includes(req.headers.origin || '') ||
      req.headers['x-khef-capture'] !== '1'
    )
      return reply
        .code(403)
        .send({ error: 'Use the local Khef UI to manage tabs.' });
  });
  await collectionRoutes(app);
  registerLibraryActions(app);
    app.get<{ Querystring: { machine?: string } }>('/sessions', async (req) => listSessions(req.query.machine || hostname()));
    app.post<{ Body: Parameters<typeof sessionAction>[0] }>('/sessions', async (req, reply) => {
      try {
        const result = await sessionAction(req.body);
        if ('batch_id' in result && (result.created || result.resume)) {
          const outcome = await parkingAction('resume', result.batch_id);
          if ('work_performed' in outcome && outcome.work_performed) await captureTabs(undefined, 'parking').catch(() => undefined);
        }
        return result;
      } catch (error) {
        return reply.code(409).send({ error: (error as Error).message });
      }
    });
    app.post('/capture', async (req, reply) => {
    if (req.headers['x-khef-capture'] !== '1')
      return reply.code(400).send({ error: 'Missing capture header' });
    return captureTabs();
  });
  app.get('/dedup/capabilities', async () => ({
    open_tab_dedup: true,
    confirm_action: 'dedup/confirm',
  }));
  app.post('/dedup/preview', async (_req, reply) => {
    try {
      return await openTabDedup.preview();
    } catch (error) {
      return reply.code(409).send({ error: (error as Error).message });
    }
  });
  app.post<{ Body: { id?: string } }>('/dedup/confirm', async (req, reply) => {
    try {
      return await openTabDedup.confirm(req.body?.id);
    } catch (error) {
      return reply.code(409).send({ error: (error as Error).message });
    }
  });
  app.post<{ Body: { id?: string } }>('/dedup/cancel', async (req, reply) => {
    try {
      return openTabDedup.cancel(req.body?.id);
    } catch (error) {
      return reply.code(409).send({ error: (error as Error).message });
    }
  });
  app.get<{ Querystring: { machine?: string; working_only?: string } }>(
    '/parking',
    async (req) =>
      parkingStatus(
        req.query.machine || hostname(),
        req.query.working_only === '1',
      ),
  );
  app.get('/parking/capabilities', async () => ({
    completed_history_limit: 10,
    keep_selection: true,
    confirm_action: 'park-selected',
    placeholder_cleanup: true,
    cleanup_action: 'park-selected-cleanup',
  }));
  app.post('/parking/windows', async () => chromeParking('windows', {}));
  for (const action of [
    'prepare',
    'open',
    'cancel',
    'park',
    'park-selected',
    'park-selected-cleanup',
    'restore',
      'resume',
    'discard',
    'pause',
    'stop',
    'destination',
    'inspect',
    'accept',
    'delete',
    'delete-completed',
  ] as const) {
    app.post<{
      Body: {
        id?: string;
        batch_ids?: string[];
        delete_scope?: 'batch' | 'item';
        page_ids?: string[];
        state_ids?: string[];
        keep_state_ids?: string[];
        cleanup_state_ids?: string[];
        window_id?: string;
        restore_window_id?: string;
        restore_launch?: string;
        state_id?: string;
        confirm_url?: string;
          session_name?: string;
          session_labels?: string[];
          session_collection_id?: string;
      };
    }>('/parking/' + action, async (req, reply) => {
      const allowed = (
        process.env.CORS_ORIGINS ||
        'http://localhost:5174,http://localhost:5173'
      )
        .split(',')
        .map((s) => s.trim());
      if (
        !['localhost', '127.0.0.1', '[::1]'].includes(req.hostname) ||
        !['localhost', '127.0.0.1', '::1'].includes(
          process.env.HOST || '127.0.0.1',
        ) ||
        !allowed.includes(req.headers.origin || '') ||
        req.headers['x-khef-capture'] !== '1'
      )
        return reply
          .code(403)
          .send({ error: 'Use the local Khef UI to manage Chrome tabs.' });
      try {
        const result = await parkingAction(action, req.body?.id, req.body);
          if (['park', 'park-selected', 'park-selected-cleanup', 'restore', 'resume'].includes(action) && 'work_performed' in result && result.work_performed) {
          // The preview snapshot predates the close. Refresh open/closed status
          // even for a partially completed batch. A failed read must not replay it.
          await captureTabs(undefined, 'parking').catch(() => {
            req.log.warn('Could not refresh captured tabs after the parking operation');
          });
        }
        return result;
      } catch (error) {
        const batchId = req.body?.id;
        req.log.warn(
          {
            component: 'browser-tab-parking',
            action,
            batchId:
              typeof batchId === 'string' && /^[a-f0-9-]{36}$/i.test(batchId)
                ? batchId
                : undefined,
          },
          'Parking request failed',
        );
        return reply.code(409).send({ error: (error as Error).message });
      }
    });
  }
  app.get<{ Querystring: { machine?: string; library_since?: string } }>(
    '/latest',
    async (req) => {
      const machine = req.query.machine || hostname();
      const snapshot = await latestTabs(machine);
      if (req.query.library_since !== undefined) {
        const version = await libraryVersion(snapshot.id);
        if (req.query.library_since !== version)
          return { ...snapshot, library_version: version, library: await libraryPages(machine) };
        return { ...snapshot, library_version: version };
      }
      return snapshot;
    },
  );
  app.post<{ Body: { page_id: string; machine: string } }>(
    '/library/remove',
    async (req, reply) => {
      try {
        return await removeLibraryPage(req.body.page_id, req.body.machine);
      } catch (error) {
        return reply.code(409).send({ error: (error as Error).message });
      }
    },
  );
  app.get('/machines', async () => ({
    current: hostname(),
    machines: await machines(),
  }));
  app.get<{ Params: { id: string }; Querystring: { machine?: string } }>(
    '/topics/:id/pages',
    async (req) => topicPages(req.query.machine || hostname(), req.params.id),
  );
  app.post<{ Body: { state_id: string } }>('/focus', async (req, reply) => {
    const rows = await query<any>(
      'SELECT t.chrome_launch,t.chrome_tab_id,s.chrome_window_id,s.exact_url FROM browser.tab_states s JOIN browser.tabs t ON t.id=s.tab_id WHERE s.id=$1 AND t.machine=$2',
      [req.body.state_id, hostname()],
    );
    if (!rows[0])
      return reply.code(404).send({ error: 'Tab not found on this Mac.' });
    const row = rows[0];
    const result = await chromeParking('focus', {
      instance: row.chrome_launch,
      item: {
        id: row.chrome_tab_id,
        window: row.chrome_window_id,
        url: row.exact_url,
      } as any,
    });
    return result.focused
      ? result
      : reply
          .code(409)
          .send({ error: 'Tab has changed or closed. Capture again.' });
  });
  app.get('/topics', async () => ({ topics: await listTopics() }));
  app.get<{
    Querystring: {
      machine?: string;
      q?: string;
      scope?: SearchScope;
      captured_only?: string;
      topic?: string;
    };
  }>('/search', async (req) =>
    searchTabs(
      req.query.machine || hostname(),
      req.query.q || '',
      req.query.scope || 'all',
      req.query.topic,
      req.query.captured_only === '1',
    ),
  );
  app.post<{
    Body: {
      id?: string;
      name: string;
      parent_id: string | null;
      position: number;
    };
  }>('/topics', async (req, reply) => {
    try {
      return await saveTopic(req.body);
    } catch {
      return reply.code(409).send({
        error:
          'Topic could not be saved. Names must be unique among siblings and folders cannot contain themselves.',
      });
    }
  });
  app.delete<{ Params: { id: string } }>('/topics/:id', async (req, reply) => {
    try {
      return await deleteTopic(req.params.id);
    } catch {
      return reply.code(409).send({
        error: 'Move or remove child topics before deleting this folder.',
      });
    }
  });
  app.post<{
    Body: {
      page_id: string;
      topic_id: string;
      position: number;
      remove?: boolean;
    };
  }>('/membership', async (req, reply) => {
    try {
      return await pageMembership(
        req.body.page_id,
        req.body.topic_id,
        req.body.position,
        req.body.remove,
      );
    } catch {
      return reply
        .code(400)
        .send({ error: 'Invalid page or topic membership.' });
    }
  });
  app.get<{ Querystring: { start: string; end: string; machine?: string } }>(
    '/history',
    async (req, reply) => {
      const start = Date.parse(req.query.start),
        end = Date.parse(req.query.end);
      if (
        !Number.isFinite(start) ||
        !Number.isFinite(end) ||
        start >= end ||
        end - start > 366 * 86400000
      )
        return reply
          .code(400)
          .send({ error: 'Choose a date range of up to one year.' });
      return summarizeHistory(
        await readCaptures(
          new Date(start),
          new Date(end),
          req.query.machine || hostname(),
        ),
        start,
        end,
      );
    },
  );
}
