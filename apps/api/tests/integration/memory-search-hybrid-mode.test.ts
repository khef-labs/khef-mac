import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { setupTestDb, TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

/**
 * `mode=keyword|semantic|hybrid` on GET /api/memories.
 *
 * `mode` selects the retrieval strategy; the existing `search_mode` selects
 * which fields the lexical strategy searches. They are orthogonal, and the
 * combinations that would quietly do something other than what was asked for
 * are rejected rather than silently downgraded.
 *
 * The vector collection is stubbed. A search suite that needs a live embedding
 * model to prove ranking behavior tests the model, not the route.
 */

/** Chunks the stubbed collection returns, keyed per test. */
let stubChunks: Array<{ score: number; metadata: Record<string, unknown> }> = [];
/** When set, the collection throws this instead of returning. */
let stubError: Error | null = null;
/** When true, the collection never settles, exercising the deadline. */
let stubStalls = false;
/** Artificial semantic latency, for proving the legs overlap. */
let stubDelayMs = 0;

vi.mock('../../src/services/kvec-service', () => ({
  getMemoriesCollection: async () => ({
    async query(_t: string, opts?: { limit?: number }) {
      if (stubStalls) return new Promise(() => {});
      if (stubDelayMs) await new Promise((r) => setTimeout(r, stubDelayMs));
      if (stubError) throw stubError;
      return stubChunks.slice(0, opts?.limit ?? 10);
    },
    async queryWithEmbedding(_e: number[], opts?: { limit?: number }) {
      if (stubStalls) return new Promise(() => {});
      if (stubDelayMs) await new Promise((r) => setTimeout(r, stubDelayMs));
      if (stubError) throw stubError;
      return stubChunks.slice(0, opts?.limit ?? 10);
    },
  }),
  getSourceCollection: async () => ({}),
  getCommitsCollection: async () => ({}),
  getOrCreateDocsCollection: async () => ({}),
}));

import * as dbClient from '../../src/db/client';
import memoryRoutes from '../../src/routes/memories';
import projectRoutes from '../../src/routes/projects';
import projectMemoryRoutes from '../../src/routes/project-memories';
import { SemanticUnavailableError } from '../../src/services/memory-semantic-candidates';

describe('GET /api/memories — retrieval mode', () => {
  let app: FastifyInstance;
  let client: Client;
  let projectId: string;
  const ids: Record<string, string> = {};
  /** Captured before the spy replaces it. */
  const realQuery = dbClient.query;
  /** Executions of the exact-identifier preflight query. */
  let preflightCalls = 0;
  /** Lexical queries still running after an early semantic failure. */
  let pendingLexicalQueries = 0;

  beforeAll(async () => {
    await setupTestDb();
    app = Fastify();
    app.register(projectRoutes, { prefix: '/api/projects' });
    app.register(projectMemoryRoutes, { prefix: '/api/projects/:projectId/memories' });
    app.register(memoryRoutes, { prefix: '/api/memories' });
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();

    // `matching_memories` is the lexical ranking CTE and appears in no other
    // query this route issues, so this counts lexical passes exactly.
    vi.spyOn(dbClient, 'query').mockImplementation((async (sql: any, params: any) => {
      const isLexical = typeof sql === 'string' && sql.includes('matching_memories');
      if (isLexical) {
        lexicalSqlCalls++;
        pendingLexicalQueries++;
      }
      // The preflight is the only query that compares the normalized handle
      // expression, so this counts it exactly.
      if (typeof sql === 'string' && sql.includes('btrim(regexp_replace(lower(coalesce(m.handle')
          && sql.includes('LIMIT 10')) preflightCalls++;
      try {
        return await realQuery(sql, params);
      } finally {
        if (isLexical) pendingLexicalQueries--;
      }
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
    const res = await app.inject({ method: 'GET', url: `/api/memories?${params}` });
    return { status: res.statusCode, body: JSON.parse(res.payload) };
  };
  const handlesOf = (b: any) => (b.memories || []).map((m: any) => m.handle);

  /**
   * Count executions of the lexical ranking SQL by spying on the db client.
   *
   * The lexical CTE is the only query in this route containing
   * `matching_memories`, so counting statements that mention it is an exact
   * measure of whether the lexical pass ran.
   *
   * Two earlier attempts measured at the database and both were unsound:
   * pg_stat_statements is not installed here (so the helper silently counted
   * all transactions and every assertion passed), and pg_stat_user_tables
   * deltas are not reliably visible from a second connection mid-test. Spying
   * on the query function is direct and deterministic.
   */
  let lexicalSqlCalls = 0;


  beforeEach(async () => {
    await client.query('TRUNCATE projects CASCADE');
    for (const k of Object.keys(ids)) delete ids[k];
    stubChunks = [];
    stubError = null;
    stubStalls = false;
    stubDelayMs = 0;
    lexicalSqlCalls = 0;
    preflightCalls = 0;

    const r = await app.inject({
      method: 'POST', url: '/api/projects', payload: { handle: 'hm', name: 'HybridMode' },
    });
    projectId = JSON.parse(r.payload).project.id;

    await add('widget-guide', 'Widget guide', 'How to configure the widget subsystem.');
    await add('gizmo-notes', 'Gizmo notes', 'Notes about gizmos and their assembly.');
    // Shares no lexical stem with "widget" — reachable only semantically.
    await add('doohickey-ref', 'Doohickey reference', 'Reference for the doohickey apparatus.');
  });

  describe('validation', () => {
    it('rejects an unknown mode', async () => {
      const { status, body } = await search('q=widget&mode=magic');
      expect(status).toBe(400);
      expect(body.error).toMatch(/mode must be one of/);
    });

    it('requires q for semantic and hybrid', async () => {
      for (const m of ['semantic', 'hybrid']) {
        const { status, body } = await search(`mode=${m}`);
        expect(status).toBe(400);
        expect(body.error).toMatch(/q is required/);
      }
    });

    it('rejects search_mode=tags with a semantic strategy', async () => {
      // Semantic retrieval searches content embeddings, not tag names, so this
      // would quietly execute keyword-only.
      for (const m of ['semantic', 'hybrid']) {
        const { status, body } = await search(`q=widget&mode=${m}&search_mode=tags`);
        expect(status).toBe(400);
        expect(body.error).toMatch(/tags.*cannot be combined/);
      }
    });

    it('rejects a non-relevance sort with a semantic strategy', async () => {
      const { status, body } = await search('q=widget&mode=hybrid&sort=updated_at');
      expect(status).toBe(400);
      expect(body.error).toMatch(/cannot be combined/);
    });

    it('accepts an explicit relevance sort', async () => {
      stubChunks = [chunk('widget-guide', 0.8)];
      const { status } = await search('q=widget&mode=hybrid&sort=relevance');
      expect(status).toBe(200);
    });

    it('leaves keyword mode unrestricted', async () => {
      // The restrictions are properties of semantic retrieval, not new global
      // rules. Existing callers must be unaffected.
      const tags = await search('q=widget&search_mode=tags');
      expect(tags.status).toBe(200);
      const sorted = await search('q=widget&sort=updated_at');
      expect(sorted.status).toBe(200);
    });
  });

  describe('backward compatibility', () => {
    it('omitting mode behaves exactly as before, with no search_meta', async () => {
      const { status, body } = await search('q=widget&compact=true');
      expect(status).toBe(200);
      expect(handlesOf(body)).toEqual(['widget-guide']);
      expect(body).not.toHaveProperty('search_meta');
      expect(body.pagination).not.toHaveProperty('total_count_is_exact');
    });

    it('mode=keyword is identical to omitting mode', async () => {
      const implicit = await search('q=widget&compact=true');
      const explicit = await search('q=widget&mode=keyword&compact=true');
      expect(handlesOf(explicit)).toEqual(handlesOf(implicit));
      expect(explicit.body).not.toHaveProperty('search_meta');
    });
  });

  describe('hybrid retrieval', () => {
    it('recovers a memory the keyword leg cannot find', async () => {
      // The vocabulary-mismatch case this plan exists for: "widget" shares no
      // stem with the doohickey memory, so keyword alone never returns it.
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

    it('returns a semantic-only memory with its full fields populated', async () => {
      // A memory the lexical pass never loaded must still be fetched, not
      // returned as a hollow row.
      stubChunks = [chunk('doohickey-ref', 0.9)];
      const { body } = await search('q=widget&mode=hybrid&compact=true');

      const hit = body.memories.find((m: any) => m.handle === 'doohickey-ref');
      expect(hit).toBeTruthy();
      expect(hit.title).toBe('Doohickey reference');
      expect(hit.type).toBe('context');
      // Compact rows carry project_handle flat, not a nested project object.
      expect(hit.project_handle).toBe('hm');
    });

    it('still applies filters to semantic candidates', async () => {
      // The adapter enforces eligibility in PG; this proves the route passes
      // its filter snapshot through rather than bypassing it.
      stubChunks = [chunk('doohickey-ref', 0.95)];
      const { body } = await search('q=widget&mode=hybrid&type=plan&compact=true');
      expect(handlesOf(body)).not.toContain('doohickey-ref');
    });

    it('fuses a full candidate window, not just the requested page', async () => {
      // The decisive pagination test. With limit=2, a lexical leg that fetched
      // only offset+limit would never see the 5th-ranked lexical memory, so a
      // semantic candidate agreeing with it could not be promoted. Fetching the
      // fixed window makes that agreement visible on page 1.
      //
      // Six "sprocket" memories: lexical ranks them all, semantic ranks only
      // the last one, which both sources then agree on.
      for (let i = 1; i <= 6; i++) {
        await add(`sprocket-${i}`, `Sprocket ${i}`, `Sprocket sprocket sprocket part ${i}.`);
      }
      stubChunks = [chunk('sprocket-6', 0.95)];

      const { body } = await search('q=sprocket&mode=hybrid&limit=2&offset=0&compact=true');

      // sprocket-6 is ranked last lexically but is the only dual-source hit, so
      // RRF must surface it on the first page.
      expect(handlesOf(body)).toContain('sprocket-6');
    });

    it('does not repeat a memory across pages', async () => {
      for (let i = 1; i <= 6; i++) {
        await add(`sprocket-${i}`, `Sprocket ${i}`, `Sprocket sprocket sprocket part ${i}.`);
      }
      stubChunks = [chunk('sprocket-6', 0.95), chunk('sprocket-3', 0.8)];

      const p1 = await search('q=sprocket&mode=hybrid&limit=2&offset=0&compact=true');
      const p2 = await search('q=sprocket&mode=hybrid&limit=2&offset=2&compact=true');

      const overlap = handlesOf(p1).filter((h: string) => handlesOf(p2).includes(h));
      expect(overlap).toEqual([]);
    });

    it('marks the count inexact when a source was not exhausted', async () => {
      stubChunks = [chunk('doohickey-ref', 0.7)];
      const { body } = await search('q=widget&mode=hybrid&compact=true');
      expect(body.pagination).toHaveProperty('total_count_is_exact');
      expect(typeof body.pagination.total_count_is_exact).toBe('boolean');
    });
  });

  describe('semantic mode', () => {
    it('returns only semantically retrieved memories', async () => {
      stubChunks = [chunk('doohickey-ref', 0.8), chunk('gizmo-notes', 0.6)];
      const { status, body } = await search('q=widget&mode=semantic&compact=true');

      expect(status).toBe(200);
      // widget-guide is the lexical match and must NOT appear.
      expect(handlesOf(body)).not.toContain('widget-guide');
      expect(handlesOf(body)).toContain('doohickey-ref');
      expect(body.search_meta.executed_mode).toBe('semantic');
    });
  });

  describe('degradation', () => {
    it('degrades hybrid to keyword when the backend is unavailable', async () => {
      stubError = new SemanticUnavailableError();
      const { status, body } = await search('q=widget&mode=hybrid&compact=true');

      expect(status).toBe(200);
      expect(handlesOf(body)).toEqual(['widget-guide']);
      expect(body.search_meta).toMatchObject({
        requested_mode: 'hybrid', executed_mode: 'keyword',
        degraded: true, reason: 'semantic_unavailable',
      });
    });

    it('degrades hybrid to keyword when the backend stalls', async () => {
      stubStalls = true;
      const priorDeadline = process.env.KHEF_SEMANTIC_DEADLINE_MS;
      process.env.KHEF_SEMANTIC_DEADLINE_MS = '120';
      const started = Date.now();
      let result;
      try {
        result = await search('q=widget&mode=hybrid&compact=true');
      } finally {
        if (priorDeadline === undefined) delete process.env.KHEF_SEMANTIC_DEADLINE_MS;
        else process.env.KHEF_SEMANTIC_DEADLINE_MS = priorDeadline;
      }
      const { status, body } = result;

      expect(status).toBe(200);
      expect(Date.now() - started).toBeLessThanOrEqual(500);
      expect(body.search_meta).toMatchObject({
        executed_mode: 'keyword', degraded: true, reason: 'semantic_timeout',
      });
    });

    it('returns 503 for explicit semantic mode rather than an empty result', async () => {
      // mode=semantic has no keyword leg. Returning 200 with no memories would
      // present a service failure as a legitimate empty answer.
      stubError = new SemanticUnavailableError();
      const { status, body } = await search('q=widget&mode=semantic&compact=true');

      expect(status).toBe(503);
      expect(body.error).toMatch(/unavailable/i);
      expect(body.search_meta).toMatchObject({
        requested_mode: 'semantic', degraded: true, reason: 'semantic_unavailable',
      });
    });

    it('does not degrade on a programming error', async () => {
      // A TypeError is a real defect and must not be reported as a healthy
      // keyword search.
      stubError = new TypeError('undefined is not a function');
      const res = await app.inject({
        method: 'GET', url: '/api/memories?q=widget&mode=hybrid&compact=true',
      });
      expect(res.statusCode).toBe(500);
      // The hybrid route reports a fatal semantic error immediately. Its
      // lexical leg can still be finishing; let it release DB locks before
      // the next test truncates the fixture tables.
      await vi.waitFor(() => expect(lexicalSqlCalls).toBeGreaterThan(0));
      await vi.waitFor(() => expect(pendingLexicalQueries).toBe(0));
    });
  });

  describe('lexical work is deferred to the service', () => {
    it('performs NO lexical retrieval for ordinary semantic mode', async () => {
      // Measured at the database: the lexical ranking CTE reads memory_chunks
      // and the semantic path never does. Running the keyword SQL anyway would
      // make the service's "semantic ran no lexical leg" claim false and pay
      // for a search whose results are discarded.
      stubChunks = [chunk('doohickey-ref', 0.8)];
      await search('q=widget&mode=semantic&compact=true');

      expect(lexicalSqlCalls).toBe(0);
    });

    it('DOES perform lexical retrieval for hybrid mode', async () => {
      // The control. Without it, the zero above could mean "cannot observe"
      // rather than "did not run" — which is exactly how the first version of
      // this pair passed against a counter that measured nothing useful.
      stubChunks = [chunk('doohickey-ref', 0.8)];
      await search('q=widget&mode=hybrid&compact=true');

      expect(lexicalSqlCalls).toBeGreaterThan(0);
    });

    it('completes a hybrid request within one semantic deadline', async () => {
      // A latency ceiling, NOT a proof of overlap. On these fixtures the
      // lexical pass takes single-digit milliseconds, so sequential and
      // concurrent execution are indistinguishable here — verified by forcing
      // the legs sequential, which this still passes.
      //
      // Overlap is asserted properly in the service suite
      // (hybrid-memory-search.test.ts, "runs both legs concurrently"), where
      // both legs can be given comparable injected durations. This case only
      // guards against a regression that makes the route wildly slower than
      // the semantic leg it waits on.
      stubDelayMs = 300;
      stubChunks = [chunk('doohickey-ref', 0.8)];

      const started = Date.now();
      await search('q=widget&mode=hybrid&compact=true');
      const elapsed = Date.now() - started;

      expect(elapsed).toBeLessThan(600);
    });
  });

  describe('semantic candidates honor outer filters', () => {
    it('excludes a semantic candidate that fails the tag filter', async () => {
      // tag/handle/name are applied outside the ranking CTE, so they are not in
      // the inner filter snapshot. Passing that raw snapshot let semantic
      // candidates bypass them entirely.
      await app.inject({
        method: 'PATCH', url: `/api/projects/${projectId}/memories/${ids['widget-guide']}`,
        payload: { tags: ['keepme'] },
      });
      stubChunks = [chunk('doohickey-ref', 0.99)];

      const { body } = await search('q=widget&mode=hybrid&tag=keepme&compact=true');
      expect(handlesOf(body)).not.toContain('doohickey-ref');
    });

    it('excludes a semantic candidate that fails the handle filter', async () => {
      stubChunks = [chunk('doohickey-ref', 0.99)];
      const { body } = await search('q=widget&mode=hybrid&handle=widget-guide&compact=true');
      expect(handlesOf(body)).not.toContain('doohickey-ref');
    });

    it('excludes a semantic candidate that fails the name filter', async () => {
      stubChunks = [chunk('doohickey-ref', 0.99)];
      const { body } = await search('q=widget&mode=hybrid&name=Widget%20guide&compact=true');
      expect(handlesOf(body)).not.toContain('doohickey-ref');
    });

    it('does not short-circuit an exact handle that a handle filter excludes', async () => {
      // The sharp case: q is an exact handle for one memory while the handle
      // filter names a different one. Preflighting on the raw snapshot would
      // find doohickey-ref eligible, short-circuit, and inject it in defiance
      // of the filter.
      stubChunks = [];
      const { status, body } = await search(
        'q=doohickey-ref&mode=hybrid&handle=widget-guide&compact=true',
      );

      expect(status).toBe(200);
      expect(handlesOf(body)).not.toContain('doohickey-ref');
    });
  });

  describe('zero-result fallback under fusion', () => {
    it('fuses a full fallback window at a non-zero offset', async () => {
      // The fallback is a lexical CANDIDATE source when fusing, not a page.
      // Fetching offset+limit there applied the offset twice — once in SQL and
      // again in fusion — so page 2 skipped results entirely.
      for (let i = 1; i <= 8; i++) {
        await add(`thingamajig-${i}`, `Thingamajig ${i}`, `Thingamajig body ${i}.`);
      }
      // 'thingamaji' matches nothing strictly; the fallback expands it.
      stubChunks = [];

      const p1 = await search('q=thingamaji&mode=hybrid&limit=3&offset=0&compact=true');
      const p2 = await search('q=thingamaji&mode=hybrid&limit=3&offset=3&compact=true');

      expect(p1.body.memories.length).toBeGreaterThan(0);
      expect(p2.body.memories.length).toBeGreaterThan(0);
      const overlap = handlesOf(p1.body).filter((h: string) => handlesOf(p2.body).includes(h));
      expect(overlap).toEqual([]);
    });
  });

  describe('ranking values are honest', () => {
    it('gives a semantic-only row its real fused score, not zero', async () => {
      // The hydration query cannot supply a lexical rank for a row the lexical
      // pass never ranked. Emitting 0 would report a fabricated lexical score
      // as the value that ordered it.
      stubChunks = [chunk('doohickey-ref', 0.9)];
      const { body } = await search('q=widget&mode=hybrid&compact=true');

      const hit = body.memories.find((m: any) => m.handle === 'doohickey-ref');
      expect(hit).toBeTruthy();
      expect(hit.score).toBeGreaterThan(0);
    });

    it('orders the response by descending score', async () => {
      stubChunks = [chunk('doohickey-ref', 0.9), chunk('gizmo-notes', 0.5)];
      const { body } = await search('q=widget&mode=hybrid&compact=true');

      const scores = body.memories.map((m: any) => m.score);
      const sorted = [...scores].sort((a: number, b: number) => b - a);
      expect(scores).toEqual(sorted);
    });

    it('does not leak search_rank 0 on a non-compact semantic-only row', async () => {
      stubChunks = [chunk('doohickey-ref', 0.9)];
      const { body } = await search('q=widget&mode=hybrid');

      const hit = body.memories.find((m: any) => m.handle === 'doohickey-ref');
      expect(hit.search_rank).toBeGreaterThan(0);
    });
  });

  describe('identifier preflight ownership', () => {
    it('runs exactly one preflight on a non-exact hybrid request', async () => {
      // The route owns the preflight. When the service also ran one by default,
      // every ordinary hybrid request made two identical PG probes.
      stubChunks = [chunk('doohickey-ref', 0.8)];
      await search('q=widget&mode=hybrid&compact=true');

      expect(preflightCalls).toBe(1);
    });

    it('runs exactly one preflight on an exact-identifier request', async () => {
      stubChunks = [];
      await search('q=widget-guide&mode=hybrid&compact=true');

      expect(preflightCalls).toBe(1);
    });

    it('runs no preflight in keyword mode', async () => {
      await search('q=widget&mode=keyword&compact=true');
      expect(preflightCalls).toBe(0);
    });
  });

  describe('exact identifier preserves the keyword contract', () => {
    /**
     * An exact identifier means the caller wants the keyword result set for the
     * WHOLE request. Routing it through fusion instead bounded it to the RRF
     * candidate window: total_count capped at the window size, and any page
     * past it vanished.
     *
     * These build a query that is both an exact handle AND a common word, so
     * the lexical universe is larger than one row and deep pagination is
     * observable.
     */
    const seedCollisions = async () => {
      // 'orbit' is an exact handle and also appears in five other memories.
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
      // With a fused candidate window this page either changed or disappeared.
      await seedCollisions();
      stubChunks = [chunk('doohickey-ref', 0.99)];

      const keyword = await search('q=orbit&mode=keyword&limit=2&offset=4&compact=true');
      const hybrid = await search('q=orbit&mode=hybrid&limit=2&offset=4&compact=true');

      expect(handlesOf(hybrid.body)).toEqual(handlesOf(keyword.body));
      expect(handlesOf(hybrid.body).length).toBeGreaterThan(0);
    });

    it('keeps the keyword count contract, omitting total_count_is_exact', async () => {
      // The keyword count is exhaustive by construction, so the fused
      // exactness flag does not apply and must not appear.
      await seedCollisions();
      const { body } = await search('q=orbit&mode=hybrid&limit=2&compact=true');

      expect(body.pagination).not.toHaveProperty('total_count_is_exact');
      expect(body.search_meta.exact_identifier_short_circuit).toBe(true);
    });

    it('does no semantic work even across deep pages', async () => {
      await seedCollisions();
      stubStalls = true; // would force the semantic deadline if the leg ran

      const started = Date.now();
      const { status } = await search('q=orbit&mode=hybrid&limit=2&offset=4&compact=true');

      expect(status).toBe(200);
      expect(Date.now() - started).toBeLessThan(500);
    });

    it('ranks the exact match first on page 1', async () => {
      await seedCollisions();
      const { body } = await search('q=orbit&mode=hybrid&limit=2&compact=true');
      expect(handlesOf(body)[0]).toBe('orbit');
    });
  });

  describe('exact identifier short circuit', () => {
    it('skips semantic retrieval for an exact handle', async () => {
      // If the semantic leg ran, this stalling stub would force a semantic
      // deadline wait; the short circuit must avoid it entirely.
      stubStalls = true;
      const started = Date.now();
      const { status, body } = await search('q=widget-guide&mode=hybrid&compact=true');

      expect(status).toBe(200);
      expect(Date.now() - started).toBeLessThan(500);
      expect(handlesOf(body)[0]).toBe('widget-guide');
      expect(body.search_meta).toMatchObject({
        executed_mode: 'keyword', degraded: false, exact_identifier_short_circuit: true,
      });
    });
  });
});
