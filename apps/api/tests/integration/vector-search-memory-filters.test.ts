import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { setupTestDb, TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

/**
 * `GET /api/vector/search` enforces filters in PostgreSQL, not in kvec metadata.
 *
 * The first version of this route's adapter migration passed an empty
 * authoritative predicate and let the kvec pushdown carry `project_id` and
 * `type` alone. Chunk metadata is a denormalized copy written at embed time, so
 * a stale or wrong value there would admit an off-project or off-type memory —
 * exactly the filter bypass the shared adapter exists to prevent, reintroduced
 * in its first consumer.
 *
 * These tests hold the source deliberately wrong: the stub ignores the pushdown
 * filter entirely and returns everything. Anything the response still excludes
 * was excluded by PostgreSQL, which is the property under test. A future caller
 * that drops the predicate makes these fail.
 */

/** Chunks the stubbed collection returns, set per test. */
let stubChunks: Array<{ score: number; metadata: Record<string, unknown> }> = [];
let lastPushdownFilter: Record<string, unknown> | undefined;
/**
 * When true the stub applies `opts.filter` as JSONB containment would —
 * equality on every key, which is exactly what kvec's `@>` does.
 *
 * Both modes are needed and they prove opposite things. Ignoring the pushdown
 * proves PG is the enforcement mechanism. Honoring it proves the pushdown is
 * not so narrow that eligible rows never reach PG at all — a false negative the
 * ignoring stub cannot detect, and did not.
 */
let stubHonorsPushdown = false;

const applyStub = (opts?: { limit?: number; filter?: Record<string, unknown> }) => {
  lastPushdownFilter = opts?.filter;
  let rows = stubChunks;
  if (stubHonorsPushdown && opts?.filter) {
    const f = opts.filter;
    rows = rows.filter((c) => Object.entries(f).every(([k, v]) => c.metadata[k] === v));
  }
  return rows.slice(0, opts?.limit ?? 10);
};

vi.mock('../../src/services/kvec-service', () => ({
  getMemoriesCollection: async () => ({
    async query(_text: string, opts?: { limit?: number; filter?: Record<string, unknown> }) {
      return applyStub(opts);
    },
    async queryWithEmbedding(_e: number[], opts?: { limit?: number; filter?: Record<string, unknown> }) {
      return applyStub(opts);
    },
  }),
  getSourceCollection: async () => ({}),
  getCommitsCollection: async () => ({}),
  getOrCreateDocsCollection: async () => ({}),
}));

import vectorRoutes from '../../src/routes/vector-search';
import projectRoutes from '../../src/routes/projects';
import projectMemoryRoutes from '../../src/routes/project-memories';

describe('GET /api/vector/search — PostgreSQL enforces eligibility', () => {
  let app: FastifyInstance;
  let client: Client;
  let projectId: string;
  let otherProjectId: string;
  const ids: Record<string, string> = {};
  const types: Record<string, string> = {};
  const projects: Record<string, string> = {};

  beforeAll(async () => {
    await setupTestDb();
    app = Fastify();
    app.register(projectRoutes, { prefix: '/api/projects' });
    app.register(projectMemoryRoutes, { prefix: '/api/projects/:projectId/memories' });
    app.register(vectorRoutes, { prefix: '/api/vector' });
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
  });

  afterAll(async () => {
    await client.end();
    await app.close();
  });

  const add = async (project: string, handle: string, title: string, type = 'context') => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/projects/${project}/memories`,
      payload: { handle, title, content: `${title} content about retrieval.`, type,
        ...(['context', 'pattern', 'commands'].includes(type) ? { parent_type: 'knowledge' } : {}),
      },
    });
    expect(res.statusCode).toBe(201);
    ids[handle] = JSON.parse(res.payload).memory.id;
    types[handle] = type;
    projects[handle] = project;
    return ids[handle];
  };

  /** Mirrors real kvec chunk metadata: memory_id plus the CONCRETE type and
   *  project, which is what makes the parent-type pushdown trap possible. */
  const chunk = (handle: string, score: number) => ({
    score,
    metadata: {
      memory_id: ids[handle],
      type: types[handle],
      project_id: projects[handle],
    } as Record<string, unknown>,
  });

  const search = async (params: string) => {
    const res = await app.inject({ method: 'GET', url: `/api/vector/search?${params}` });
    return { status: res.statusCode, body: JSON.parse(res.payload) };
  };
  const handlesOf = (b: any) => (b.memories || []).map((m: any) => m.handle);

  beforeEach(async () => {
    await client.query('TRUNCATE projects CASCADE');
    for (const k of Object.keys(ids)) delete ids[k];
    stubChunks = [];
    lastPushdownFilter = undefined;
    stubHonorsPushdown = false;
    for (const k of Object.keys(types)) delete types[k];
    for (const k of Object.keys(projects)) delete projects[k];

    const mk = async (handle: string, name: string) => {
      const r = await app.inject({ method: 'POST', url: '/api/projects', payload: { handle, name } });
      return JSON.parse(r.payload).project.id as string;
    };
    projectId = await mk('vs-main', 'VS Main');
    otherProjectId = await mk('vs-other', 'VS Other');

    await add(projectId, 'in-scope', 'In Scope');
    await add(otherProjectId, 'out-of-scope', 'Out Of Scope');
    await add(projectId, 'a-plan', 'A Plan', 'plan');
  });

  it('excludes an off-project memory the source wrongly returned', async () => {
    // Stale chunk metadata: the source hands back a memory from another project
    // despite the project filter. PG must drop it.
    stubChunks = [chunk('out-of-scope', 0.99), chunk('in-scope', 0.40)];

    const { status, body } = await search(`q=retrieval&project_id=${projectId}`);
    expect(status).toBe(200);
    expect(handlesOf(body)).toEqual(['in-scope']);
  });

  it('excludes an off-type memory the source wrongly returned', async () => {
    stubChunks = [chunk('a-plan', 0.99), chunk('in-scope', 0.40)];

    const { status, body } = await search('q=retrieval&type=context');
    expect(status).toBe(200);
    expect(handlesOf(body)).toEqual(['in-scope']);
  });

  it('pushes a CONCRETE type down to kvec as an optimization', async () => {
    // Pushdown is not the enforcement mechanism, but dropping it would make
    // every query scan the whole collection.
    stubChunks = [chunk('in-scope', 0.5)];

    await search(`q=retrieval&project_id=${projectId}&type=context`);
    expect(lastPushdownFilter).toEqual({ project_id: projectId, type: 'context' });
  });

  it('does NOT push a PARENT type down, so child chunks still reach PG', async () => {
    // kvec metadata stores the concrete type and its filter is JSONB
    // containment — equality, no OR/IN. Pushing {type:'knowledge'} is applied
    // before PG sees anything, so every context/pattern/commands chunk would be
    // invisible. Measured live: 6 reachable, 511 hidden.
    stubChunks = [chunk('in-scope', 0.5)];

    await search(`q=retrieval&project_id=${projectId}&type=knowledge`);
    expect(lastPushdownFilter).toEqual({ project_id: projectId });
    expect(lastPushdownFilter).not.toHaveProperty('type');
  });

  it('expands a parent type to its family even when the source honors pushdown', async () => {
    // The decisive test. With a stub that applies the pushdown the way kvec
    // does, a {type:'knowledge'} pushdown would filter out the `context` chunk
    // before PG ran and return nothing. The earlier version of this test used a
    // pushdown-ignoring stub and passed against the broken behavior.
    stubHonorsPushdown = true;
    // `commands` and `knowledge` itself cannot be created through this route
    // (they require the knowledge endpoints), so the family is exercised with
    // its two directly-creatable children. Two distinct concrete types are
    // enough: a {type:'knowledge'} pushdown matches neither.
    await add(projectId, 'a-pattern', 'A Pattern', 'pattern');

    stubChunks = [
      chunk('in-scope', 0.9),   // context — knowledge child
      chunk('a-pattern', 0.8),  // pattern — knowledge child
      chunk('a-plan', 0.6),     // plan — outside the family
    ];

    const { body } = await search('q=retrieval&type=knowledge');
    expect(handlesOf(body)).toEqual(['in-scope', 'a-pattern']);
  });

  it('still narrows by concrete type when the source honors pushdown', async () => {
    stubHonorsPushdown = true;
    stubChunks = [chunk('in-scope', 0.9), chunk('a-plan', 0.8)];

    const { body } = await search('q=retrieval&type=context');
    expect(handlesOf(body)).toEqual(['in-scope']);
  });

  it('rejects a malformed project_id with 400 rather than a 500 or a silent 200', async () => {
    // project_id lands in `m.project_id = $n`, inferred as uuid. A malformed
    // value raises 22P02 once candidates exist, and passes unnoticed when none
    // do because the eligibility query never runs.
    stubChunks = [chunk('in-scope', 0.5)];
    const withCandidates = await search('q=retrieval&project_id=not-a-uuid');
    expect(withCandidates.status).toBe(400);
    expect(withCandidates.body.error).toMatch(/project_id must be a UUID/);

    // Same answer with no candidates — the validation is not accidentally
    // dependent on the semantic path executing.
    stubChunks = [];
    const withoutCandidates = await search('q=retrieval&project_id=not-a-uuid');
    expect(withoutCandidates.status).toBe(400);
  });

  it('rejects an unknown type rather than silently returning everything', async () => {
    stubChunks = [chunk('in-scope', 0.8)];

    const { status, body } = await search('q=retrieval&type=not-a-real-type');
    expect(status).toBe(400);
    expect(body.error).toMatch(/Invalid memory type/);
  });

  it('preserves the response shape, with semantic_score as raw similarity', async () => {
    // in-scope is a context (evergreen 1.6). The adjusted value used for
    // ranking must not leak into semantic_score, which callers read as cosine.
    stubChunks = [chunk('in-scope', 0.5)];

    const { body } = await search('q=retrieval');
    const hit = body.memories.find((m: any) => m.handle === 'in-scope');
    expect(hit.semantic_score).toBeCloseTo(0.5, 5);
    expect(body.pagination).toMatchObject({ limit: 10, offset: 0, has_more: false });
  });

  it('returns an empty result when every candidate is filtered out', async () => {
    stubChunks = [chunk('out-of-scope', 0.99)];

    const { status, body } = await search(`q=retrieval&project_id=${projectId}`);
    expect(status).toBe(200);
    expect(body.memories).toEqual([]);
    expect(body.pagination.total_count).toBe(0);
  });
});
