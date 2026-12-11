import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { setupTestDb, TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

/**
 * Hybrid route parity: `GET /api/memories?project_id=X` vs
 * `GET /api/projects/X/memories`, for the same server-side scope.
 *
 * The two routes wire hybrid retrieval separately — their own filter snapshots,
 * their own lexical SQL, their own response shaping — so shared services do not
 * by themselves guarantee agreement. Asserting the same properties twice, once
 * per route, would pass even if the two returned different orders; only a
 * direct comparison catches divergence, which is the failure mode the lexical
 * plan spent five phases removing from the keyword path.
 *
 * Comparison is scope-fair by construction: the global request is scoped to the
 * same project the scoped route addresses by path.
 *
 * A SECOND project exists and its memory is ranked highest by the semantic stub.
 * It must appear in neither response. Without it, dropping project eligibility
 * from a semantic predicate would leak foreign candidates and no test would
 * notice.
 */

let stubChunks: Array<{ score: number; metadata: Record<string, unknown> }> = [];

vi.mock('../../src/services/kvec-service', () => ({
  getMemoriesCollection: async () => ({
    async query(_t: string, opts?: { limit?: number }) {
      return stubChunks.slice(0, opts?.limit ?? 10);
    },
    async queryWithEmbedding(_e: number[], opts?: { limit?: number }) {
      return stubChunks.slice(0, opts?.limit ?? 10);
    },
  }),
  getSourceCollection: async () => ({}),
  getCommitsCollection: async () => ({}),
  getOrCreateDocsCollection: async () => ({}),
}));

import memoryRoutes from '../../src/routes/memories';
import projectRoutes from '../../src/routes/projects';
import projectMemoryRoutes from '../../src/routes/project-memories';

describe('Hybrid search route parity', () => {
  let app: FastifyInstance;
  let client: Client;
  let projectId: string;
  let otherProjectId: string;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    await setupTestDb();
    app = Fastify();
    app.register(projectRoutes, { prefix: '/api/projects' });
    app.register(projectMemoryRoutes, { prefix: '/api/projects/:projectId/memories' });
    app.register(memoryRoutes, { prefix: '/api/memories' });
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await client.end();
    await app.close();
  });

  const add = async (project: string, handle: string, title: string, content: string) => {
    const res = await app.inject({
      method: 'POST', url: `/api/projects/${project}/memories`,
      payload: { handle, title, content, type: 'context', parent_type: 'knowledge' },
    });
    expect(res.statusCode).toBe(201);
    ids[handle] = JSON.parse(res.payload).memory.id;
    return ids[handle];
  };

  const chunk = (handle: string, score: number) => ({
    score,
    metadata: { memory_id: ids[handle] } as Record<string, unknown>,
  });

  /** Same logical request, expressed through each route. */
  const bothRoutes = async (params: string) => {
    const g = await app.inject({
      method: 'GET', url: `/api/memories?project_id=${projectId}&${params}`,
    });
    const s = await app.inject({
      method: 'GET', url: `/api/projects/${projectId}/memories?${params}`,
    });
    return {
      global: { status: g.statusCode, body: JSON.parse(g.payload) },
      scoped: { status: s.statusCode, body: JSON.parse(s.payload) },
    };
  };

  const handlesOf = (b: any) => (b.memories || []).map((m: any) => m.handle);
  const scoresOf = (b: any) => (b.memories || []).map((m: any) => m.score);

  beforeEach(async () => {
    await client.query('TRUNCATE projects CASCADE');
    for (const k of Object.keys(ids)) delete ids[k];
    stubChunks = [];

    const mk = async (handle: string, name: string) => {
      const r = await app.inject({ method: 'POST', url: '/api/projects', payload: { handle, name } });
      return JSON.parse(r.payload).project.id as string;
    };
    projectId = await mk('parity-main', 'Parity Main');
    otherProjectId = await mk('parity-other', 'Parity Other');

    // In scope. All mention "widget" so the lexical leg ranks several.
    await add(projectId, 'widget-alpha', 'Widget alpha', 'Widget configuration alpha notes.');
    await add(projectId, 'widget-beta', 'Widget beta', 'Widget configuration beta notes.');
    await add(projectId, 'widget-gamma', 'Widget gamma', 'Widget configuration gamma notes.');
    // Shares no lexical stem — reachable only through semantic retrieval.
    await add(projectId, 'doohickey-ref', 'Doohickey reference', 'Reference for the apparatus.');

    // OUT of scope, and deliberately the highest-scoring semantic candidate.
    await add(otherProjectId, 'foreign-widget', 'Foreign widget', 'Widget notes elsewhere.');
  });

  it('returns identical ordering and scores for the same scope', async () => {
    stubChunks = [
      chunk('foreign-widget', 0.99), // must be excluded by BOTH routes
      chunk('doohickey-ref', 0.80),
      chunk('widget-gamma', 0.60),
    ];

    const { global, scoped } = await bothRoutes('q=widget&mode=hybrid&compact=true&limit=10');

    expect(global.status).toBe(200);
    expect(scoped.status).toBe(200);
    expect(handlesOf(scoped.body)).toEqual(handlesOf(global.body));
    // Fusion is deterministic, so scores must match exactly, not approximately.
    expect(scoresOf(scoped.body)).toEqual(scoresOf(global.body));
    expect(handlesOf(global.body).length).toBeGreaterThan(1);
  });

  it('excludes a foreign high-scoring semantic candidate from both routes', async () => {
    // The decisive scope test. foreign-widget outscores everything, so any
    // route that omits project eligibility from its semantic predicate surfaces
    // it immediately.
    stubChunks = [chunk('foreign-widget', 0.99), chunk('doohickey-ref', 0.70)];

    const { global, scoped } = await bothRoutes('q=widget&mode=hybrid&compact=true&limit=10');

    expect(handlesOf(global.body)).not.toContain('foreign-widget');
    expect(handlesOf(scoped.body)).not.toContain('foreign-widget');
    // And the in-scope semantic-only memory IS recovered, so the exclusion is
    // not merely "semantic returned nothing".
    expect(handlesOf(global.body)).toContain('doohickey-ref');
    expect(handlesOf(scoped.body)).toContain('doohickey-ref');
  });

  it('agrees on pagination semantics across pages', async () => {
    stubChunks = [chunk('doohickey-ref', 0.85), chunk('widget-gamma', 0.55)];

    const p1 = await bothRoutes('q=widget&mode=hybrid&compact=true&limit=2&offset=0');
    const p2 = await bothRoutes('q=widget&mode=hybrid&compact=true&limit=2&offset=2');

    expect(handlesOf(p1.scoped.body)).toEqual(handlesOf(p1.global.body));
    expect(handlesOf(p2.scoped.body)).toEqual(handlesOf(p2.global.body));
    expect(p1.scoped.body.pagination.total_count).toBe(p1.global.body.pagination.total_count);
    expect(p1.scoped.body.pagination.total_count_is_exact)
      .toBe(p1.global.body.pagination.total_count_is_exact);
    expect(p1.scoped.body.pagination.has_more).toBe(p1.global.body.pagination.has_more);
  });

  it('agrees on search_meta', async () => {
    stubChunks = [chunk('doohickey-ref', 0.8)];
    const { global, scoped } = await bothRoutes('q=widget&mode=hybrid&compact=true');

    expect(scoped.body.search_meta).toEqual(global.body.search_meta);
  });

  it('agrees in semantic-only mode', async () => {
    stubChunks = [chunk('foreign-widget', 0.99), chunk('doohickey-ref', 0.8), chunk('widget-beta', 0.6)];

    const { global, scoped } = await bothRoutes('q=widget&mode=semantic&compact=true&limit=10');

    expect(handlesOf(scoped.body)).toEqual(handlesOf(global.body));
    expect(handlesOf(global.body)).not.toContain('foreign-widget');
  });

  it('agrees on an exact-identifier request, including counts', async () => {
    stubChunks = [chunk('foreign-widget', 0.99)];

    const { global, scoped } = await bothRoutes('q=widget-alpha&mode=hybrid&compact=true&limit=10');

    expect(handlesOf(scoped.body)).toEqual(handlesOf(global.body));
    expect(handlesOf(global.body)[0]).toBe('widget-alpha');
    expect(scoped.body.pagination.total_count).toBe(global.body.pagination.total_count);
    expect(scoped.body.search_meta.exact_identifier_short_circuit).toBe(true);
    expect(global.body.search_meta.exact_identifier_short_circuit).toBe(true);
  });

  it('agrees when a filter excludes most candidates', async () => {
    await app.inject({
      method: 'PATCH', url: `/api/projects/${projectId}/memories/${ids['widget-beta']}`,
      payload: { tags: ['keepme'] },
    });
    stubChunks = [chunk('doohickey-ref', 0.9), chunk('foreign-widget', 0.95)];

    const { global, scoped } = await bothRoutes('q=widget&mode=hybrid&tag=keepme&compact=true');

    expect(handlesOf(scoped.body)).toEqual(handlesOf(global.body));
    expect(handlesOf(global.body)).toEqual(['widget-beta']);
  });
});
