import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { setupTestDb, TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

/**
 * `mode=keyword|semantic|hybrid` on GET /api/projects/:id/memories.
 *
 * The scoped route must match the cross-project route exactly. The two have
 * drifted before — the lexical plan spent five phases removing divergence in
 * their ranking, so this suite asserts the same contracts rather than assuming
 * shared code guarantees them.
 *
 * One real asymmetry is load-bearing here: this route stores its filter clause
 * WITHOUT a trailing `AND `, where the global route stores it with one. The
 * route normalizes before handing it to the shared service; if that
 * normalization is wrong, the filter tests below fail with a SQL error rather
 * than a wrong result.
 */

let stubChunks: Array<{ score: number; metadata: Record<string, unknown> }> = [];
let stubError: Error | null = null;
let stubStalls = false;

vi.mock('../../src/services/kvec-service', () => ({
  getMemoriesCollection: async () => ({
    async query(_t: string, opts?: { limit?: number }) {
      if (stubStalls) return new Promise(() => {});
      if (stubError) throw stubError;
      return stubChunks.slice(0, opts?.limit ?? 10);
    },
    async queryWithEmbedding(_e: number[], opts?: { limit?: number }) {
      if (stubStalls) return new Promise(() => {});
      if (stubError) throw stubError;
      return stubChunks.slice(0, opts?.limit ?? 10);
    },
  }),
  getSourceCollection: async () => ({}),
  getCommitsCollection: async () => ({}),
  getOrCreateDocsCollection: async () => ({}),
}));

import * as dbClient from '../../src/db/client';
import projectRoutes from '../../src/routes/projects';
import projectMemoryRoutes from '../../src/routes/project-memories';
import { SemanticUnavailableError } from '../../src/services/memory-semantic-candidates';

describe('GET /api/projects/:id/memories — retrieval mode', () => {
  let app: FastifyInstance;
  let client: Client;
  let projectId: string;
  const ids: Record<string, string> = {};
  const realQuery = dbClient.query;
  let lexicalSqlCalls = 0;
  let preflightCalls = 0;

  beforeAll(async () => {
    await setupTestDb();
    app = Fastify();
    app.register(projectRoutes, { prefix: '/api/projects' });
    app.register(projectMemoryRoutes, { prefix: '/api/projects/:projectId/memories' });
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();

    vi.spyOn(dbClient, 'query').mockImplementation((async (sql: any, params: any) => {
      if (typeof sql === 'string' && sql.includes('matching_memories')) lexicalSqlCalls++;
      // The preflight is the only query comparing the normalized handle.
      if (typeof sql === 'string'
          && sql.includes('btrim(regexp_replace(lower(coalesce(m.handle')
          && sql.includes('LIMIT 10')) preflightCalls++;
      return await realQuery(sql, params);
    }) as any);
  });

  afterAll(async () => {
    // Restore the db-client spy. Two suites install one on the same module, so
    // leaving it in place lets a later suite inherit this one's counter and
    // fail only in a full run.
    vi.restoreAllMocks();
    await client.end();
    await app.close();
  });

  const add = async (handle: string, title: string, content: string, type = 'context') => {
    const res = await app.inject({
      method: 'POST', url: `/api/projects/${projectId}/memories`,
      payload: { handle, title, content, type, ...(['context', 'pattern', 'commands'].includes(type) ? { parent_type: 'knowledge' } : {}) },
    });
    expect(res.statusCode).toBe(201);
    ids[handle] = JSON.parse(res.payload).memory.id;
    return ids[handle];
  };

  const chunk = (handle: string, score: number) => ({
    score,
    metadata: { memory_id: ids[handle] } as Record<string, unknown>,
  });

  const search = async (params: string) => {
    const res = await app.inject({
      method: 'GET', url: `/api/projects/${projectId}/memories?${params}`,
    });
    return { status: res.statusCode, body: JSON.parse(res.payload) };
  };
  const handlesOf = (b: any) => (b.memories || []).map((m: any) => m.handle);

  beforeEach(async () => {
    await client.query('TRUNCATE projects CASCADE');
    for (const k of Object.keys(ids)) delete ids[k];
    stubChunks = [];
    stubError = null;
    stubStalls = false;
    lexicalSqlCalls = 0;
    preflightCalls = 0;

    const r = await app.inject({
      method: 'POST', url: '/api/projects', payload: { handle: 'ph', name: 'ProjHybrid' },
    });
    projectId = JSON.parse(r.payload).project.id;

    await add('widget-guide', 'Widget guide', 'How to configure the widget subsystem.');
    await add('gizmo-notes', 'Gizmo notes', 'Notes about gizmos and their assembly.');
    await add('doohickey-ref', 'Doohickey reference', 'Reference for the doohickey apparatus.');
  });

  describe('validation matches the cross-project route', () => {
    it('rejects an unknown mode', async () => {
      const { status, body } = await search('q=widget&mode=magic');
      expect(status).toBe(400);
      expect(body.error).toMatch(/mode must be one of/);
    });

    it('requires q for semantic and hybrid', async () => {
      for (const m of ['semantic', 'hybrid']) {
        const { status } = await search(`mode=${m}`);
        expect(status).toBe(400);
      }
    });

    it('rejects search_mode=tags with a semantic strategy', async () => {
      const { status, body } = await search('q=widget&mode=hybrid&search_mode=tags');
      expect(status).toBe(400);
      expect(body.error).toMatch(/tags.*cannot be combined/);
    });

    it('rejects a non-relevance sort with a semantic strategy', async () => {
      const { status } = await search('q=widget&mode=hybrid&sort=updated_at');
      expect(status).toBe(400);
    });

    it('leaves keyword mode unrestricted', async () => {
      expect((await search('q=widget&search_mode=tags')).status).toBe(200);
      expect((await search('q=widget&sort=updated_at')).status).toBe(200);
    });
  });

  describe('backward compatibility', () => {
    it('omitting mode behaves as before, with no search_meta', async () => {
      const { status, body } = await search('q=widget&compact=true');
      expect(status).toBe(200);
      expect(handlesOf(body)).toEqual(['widget-guide']);
      expect(body).not.toHaveProperty('search_meta');
      expect(body.pagination).not.toHaveProperty('total_count_is_exact');
    });
  });

  describe('hybrid retrieval', () => {
    it('recovers a memory the keyword leg cannot find', async () => {
      const keyword = await search('q=widget&compact=true');
      expect(handlesOf(keyword)).not.toContain('doohickey-ref');

      stubChunks = [chunk('doohickey-ref', 0.71)];
      const { status, body } = await search('q=widget&mode=hybrid&compact=true');

      expect(status).toBe(200);
      expect(handlesOf(body)).toContain('doohickey-ref');
      expect(body.search_meta).toMatchObject({
        requested_mode: 'hybrid', executed_mode: 'hybrid', degraded: false,
      });
    });

    it('hydrates a semantic-only row with its full fields', async () => {
      stubChunks = [chunk('doohickey-ref', 0.9)];
      const { body } = await search('q=widget&mode=hybrid&compact=true');

      const hit = body.memories.find((m: any) => m.handle === 'doohickey-ref');
      expect(hit.title).toBe('Doohickey reference');
      expect(hit.type).toBe('context');
    });

    it('gives a semantic-only row its real fused score, not zero', async () => {
      stubChunks = [chunk('doohickey-ref', 0.9)];
      const { body } = await search('q=widget&mode=hybrid&compact=true');

      const hit = body.memories.find((m: any) => m.handle === 'doohickey-ref');
      expect(hit.score).toBeGreaterThan(0);
    });
  });

  describe('semantic candidates honor outer filters', () => {
    // These also prove the clause-shape normalization: this route stores its
    // filter clause without a trailing AND, so a naive hand-off produces
    // invalid SQL rather than a wrong answer.
    it('excludes a semantic candidate that fails the tag filter', async () => {
      await app.inject({
        method: 'PATCH', url: `/api/projects/${projectId}/memories/${ids['widget-guide']}`,
        payload: { tags: ['keepme'] },
      });
      stubChunks = [chunk('doohickey-ref', 0.99)];

      const { status, body } = await search('q=widget&mode=hybrid&tag=keepme&compact=true');
      expect(status).toBe(200);
      expect(handlesOf(body)).not.toContain('doohickey-ref');
    });

    it('excludes a semantic candidate that fails the handle filter', async () => {
      stubChunks = [chunk('doohickey-ref', 0.99)];
      const { status, body } = await search('q=widget&mode=hybrid&handle=widget-guide&compact=true');
      expect(status).toBe(200);
      expect(handlesOf(body)).not.toContain('doohickey-ref');
    });

    it('does not short-circuit an exact handle a handle filter excludes', async () => {
      stubChunks = [];
      const { status, body } = await search(
        'q=doohickey-ref&mode=hybrid&handle=widget-guide&compact=true',
      );
      expect(status).toBe(200);
      expect(handlesOf(body)).not.toContain('doohickey-ref');
    });

    it('excludes a semantic candidate that fails the type filter', async () => {
      stubChunks = [chunk('doohickey-ref', 0.99)];
      const { body } = await search('q=widget&mode=hybrid&type=plan&compact=true');
      expect(handlesOf(body)).not.toContain('doohickey-ref');
    });
  });

  describe('identifier preflight ownership', () => {
    it('runs exactly one preflight on a non-exact hybrid request', async () => {
      stubChunks = [chunk('doohickey-ref', 0.8)];
      await search('q=widget&mode=hybrid&compact=true');
      expect(preflightCalls).toBe(1);
    });

    it('runs exactly one preflight on an exact-identifier request', async () => {
      await search('q=widget-guide&mode=hybrid&compact=true');
      expect(preflightCalls).toBe(1);
    });

    it('runs no preflight in keyword mode', async () => {
      await search('q=widget&mode=keyword&compact=true');
      expect(preflightCalls).toBe(0);
    });
  });

  describe('lexical work is deferred', () => {
    it('performs NO lexical retrieval for ordinary semantic mode', async () => {
      stubChunks = [chunk('doohickey-ref', 0.8)];
      await search('q=widget&mode=semantic&compact=true');
      expect(lexicalSqlCalls).toBe(0);
    });

    it('DOES perform lexical retrieval for hybrid mode', async () => {
      stubChunks = [chunk('doohickey-ref', 0.8)];
      await search('q=widget&mode=hybrid&compact=true');
      expect(lexicalSqlCalls).toBeGreaterThan(0);
    });
  });

  describe('exact identifier preserves the keyword contract', () => {
    const seedCollisions = async () => {
      await add('orbit', 'Orbit', 'The orbit handle memory.');
      for (let i = 1; i <= 5; i++) {
        await add(`orbit-satellite-${i}`, `Satellite ${i}`, `Discussion of orbit mechanics ${i}.`);
      }
    };

    it('reports the same total_count as explicit keyword mode', async () => {
      await seedCollisions();
      stubChunks = [chunk('doohickey-ref', 0.99)];

      const keyword = await search('q=orbit&mode=keyword&limit=2&compact=true');
      const hybrid = await search('q=orbit&mode=hybrid&limit=2&compact=true');

      expect(hybrid.body.pagination.total_count).toBe(keyword.body.pagination.total_count);
      expect(keyword.body.pagination.total_count).toBeGreaterThan(2);
    });

    it('serves deep pages identically to keyword mode', async () => {
      await seedCollisions();
      stubChunks = [chunk('doohickey-ref', 0.99)];

      const keyword = await search('q=orbit&mode=keyword&limit=2&offset=4&compact=true');
      const hybrid = await search('q=orbit&mode=hybrid&limit=2&offset=4&compact=true');

      expect(handlesOf(hybrid.body)).toEqual(handlesOf(keyword.body));
      expect(handlesOf(hybrid.body).length).toBeGreaterThan(0);
    });

    it('omits total_count_is_exact, keeping the keyword count contract', async () => {
      await seedCollisions();
      const { body } = await search('q=orbit&mode=hybrid&limit=2&compact=true');

      expect(body.pagination).not.toHaveProperty('total_count_is_exact');
      expect(body.search_meta.exact_identifier_short_circuit).toBe(true);
    });

    it('does no semantic work, even across deep pages', async () => {
      await seedCollisions();
      stubStalls = true;

      const started = Date.now();
      const { status } = await search('q=orbit&mode=hybrid&limit=2&offset=4&compact=true');

      expect(status).toBe(200);
      expect(Date.now() - started).toBeLessThan(500);
    });
  });

  describe('degradation', () => {
    it('degrades hybrid to keyword when the backend is unavailable', async () => {
      stubError = new SemanticUnavailableError();
      const { status, body } = await search('q=widget&mode=hybrid&compact=true');

      expect(status).toBe(200);
      expect(handlesOf(body)).toEqual(['widget-guide']);
      expect(body.search_meta).toMatchObject({
        executed_mode: 'keyword', degraded: true, reason: 'semantic_unavailable',
      });
    });

    it('degrades hybrid to keyword when the backend stalls', async () => {
      stubStalls = true;
      const { status, body } = await search('q=widget&mode=hybrid&compact=true');

      expect(status).toBe(200);
      expect(body.search_meta).toMatchObject({
        executed_mode: 'keyword', degraded: true, reason: 'semantic_timeout',
      });
    });

    it('returns 503 for explicit semantic mode', async () => {
      stubError = new SemanticUnavailableError();
      const { status, body } = await search('q=widget&mode=semantic&compact=true');

      expect(status).toBe(503);
      expect(body.search_meta).toMatchObject({
        requested_mode: 'semantic', degraded: true, reason: 'semantic_unavailable',
      });
    });

    it('does not degrade on a programming error', async () => {
      stubError = new TypeError('undefined is not a function');
      const res = await app.inject({
        method: 'GET',
        url: `/api/projects/${projectId}/memories?q=widget&mode=hybrid&compact=true`,
      });
      expect(res.statusCode).toBe(500);
    });
  });
});
