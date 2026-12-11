import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { setupTestDb, TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

/**
 * `unified_search`'s memories leg vs the dedicated hybrid route.
 *
 * The leg previously carried its own lexical SQL and merged the two sources by
 * keeping whichever raw score was larger — `ts_rank`, normalized per query and
 * reaching 1.0 on a sparse result set, against cosine similarity clustered near
 * 0.5. Measured on the live corpus before the change, the two paths agreed on a
 * mean of 2.3 of 5 top results for the same query and scope.
 *
 * Asserting properties of one path proves nothing about agreement, so these
 * compare the two directly. The vector source is stubbed throughout: a suite
 * that needs a live embedding model to prove ranking parity is testing the
 * model, not the code.
 */

/** Chunks the stubbed collection returns. */
let stubChunks: Array<{ score: number; metadata: Record<string, unknown> }> = [];
/** Thrown by the collection instead of returning, when set. */
let stubError: Error | null = null;
/** Records how the collection was reached, to prove embed-once. */
let collectionCalls: { query: number; queryWithEmbedding: number; embed: number };
/** Vectors handed to queryWithEmbedding, to prove the SHARED one was reused. */
let embeddingsSeen: number[][];
/** Thrown by the shared embedder, to exercise the failed-embed path. */
let sharedEmbedError: Error | null = null;
/** Counts sessions-backend work, to prove the fan-out continued. */
let sessionsCalls = 0;
/** Thrown while preparing the memory scope, to exercise backend isolation. */
let hiddenLookupError: Error | null = null;
/** When set, scope preparation blocks on this until released — used to prove
 *  the shared embed starts without waiting for it. */
let hiddenLookupGate: Promise<void> | null = null;
/** Records the order in which the two phases began. */
let phaseOrder: string[] = [];

const SHARED_VECTOR = new Array(768).fill(0).map((_, i) => (i % 7) / 10);

vi.mock('../../src/services/kvec-service', () => ({
  getMemoriesCollection: async () => ({
    async query(_t: string, opts?: { limit?: number }) {
      collectionCalls.query++;
      if (stubError) throw stubError;
      return stubChunks.slice(0, opts?.limit ?? 10);
    },
    async queryWithEmbedding(e: number[], opts?: { limit?: number }) {
      collectionCalls.queryWithEmbedding++;
      embeddingsSeen.push(e);
      if (stubError) throw stubError;
      return stubChunks.slice(0, opts?.limit ?? 10);
    },
  }),
  getSourceCollection: async () => ({}),
  getCommitsCollection: async () => ({}),
  getOrCreateDocsCollection: async () => ({}),
  // A working sessions backend, so the isolation test proves the fan-out
  // continued rather than merely that the response shape survived.
  getSessionsCollection: async () => ({
    async query(_t: string) { sessionsCalls++; return []; },
    async queryWithEmbedding(_e: number[]) { sessionsCalls++; return []; },
  }),
  // The shared fan-out embedder. Counting calls here is what proves embed-once:
  // exactly one for the whole request, regardless of how many backends run.
  getKvec: () => ({
    getEmbedder: () => ({
      async embed(_texts: string[]) {
        collectionCalls.embed++;
        phaseOrder.push('embed:start');
        if (sharedEmbedError) throw sharedEmbedError;
        return [SHARED_VECTOR];
      },
    }),
  }),
}));

vi.mock('../../src/utils/hidden-projects', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/utils/hidden-projects')>();
  return {
    ...actual,
    getHiddenProjectHandles: async () => {
      phaseOrder.push('scope:start');
      if (hiddenLookupGate) await hiddenLookupGate;
      if (hiddenLookupError) throw hiddenLookupError;
      return actual.getHiddenProjectHandles();
    },
  };
});

import unifiedSearchRoutes from '../../src/routes/unified-search';
import memoryRoutes from '../../src/routes/memories';
import projectRoutes from '../../src/routes/projects';
import projectMemoryRoutes from '../../src/routes/project-memories';
import { SemanticUnavailableError } from '../../src/services/memory-semantic-candidates';

describe('unified_search memories leg — parity with the hybrid route', () => {
  let app: FastifyInstance;
  let client: Client;
  let projectId: string;
  let hiddenProjectId: string;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    await setupTestDb();
    app = Fastify();
    app.register(projectRoutes, { prefix: '/api/projects' });
    app.register(projectMemoryRoutes, { prefix: '/api/projects/:projectId/memories' });
    app.register(memoryRoutes, { prefix: '/api/memories' });
    app.register(unifiedSearchRoutes, { prefix: '/api/search' });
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

  /** The same logical request through both paths. */
  const bothPaths = async (q: string, extra = '') => {
    const eq = encodeURIComponent(q);
    const u = await app.inject({
      method: 'GET', url: `/api/search?q=${eq}&backends=memories&project=uni&limit=10${extra}`,
    });
    const h = await app.inject({
      method: 'GET',
      url: `/api/memories?q=${eq}&mode=hybrid&project_id=${projectId}&limit=10&compact=true`,
    });
    return {
      unified: JSON.parse(u.payload),
      hybrid: JSON.parse(h.payload),
    };
  };

  const handlesOf = (b: any) => (b.memories || []).map((m: any) => m.handle);

  beforeEach(async () => {
    await client.query('TRUNCATE projects CASCADE');
    for (const k of Object.keys(ids)) delete ids[k];
    stubChunks = [];
    stubError = null;
    sharedEmbedError = null;
    collectionCalls = { query: 0, queryWithEmbedding: 0, embed: 0 };
    embeddingsSeen = [];
    sessionsCalls = 0;
    hiddenLookupError = null;
    hiddenLookupGate = null;
    phaseOrder = [];
    await client.query("DELETE FROM settings WHERE key = 'projects.hidden'");

    const mk = async (handle: string, name: string) => {
      const r = await app.inject({ method: 'POST', url: '/api/projects', payload: { handle, name } });
      return JSON.parse(r.payload).project.id as string;
    };
    projectId = await mk('uni', 'Unified');
    hiddenProjectId = await mk('uni-hidden', 'Unified Hidden');

    await add(projectId, 'widget-alpha', 'Widget alpha', 'Widget configuration alpha notes.');
    await add(projectId, 'widget-beta', 'Widget beta', 'Widget configuration beta notes.');
    await add(projectId, 'widget-gamma', 'Widget gamma', 'Widget configuration gamma notes.');
    // Shares no lexical stem with "widget" — reachable only semantically.
    await add(projectId, 'doohickey-ref', 'Doohickey reference', 'Reference for the apparatus.');
  });

  describe('backend selection', () => {
    it('excludes Slack from the default response', async () => {
      const response = await app.inject({ method: 'GET', url: '/api/search?q=widget' });
      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.payload);
      expect(body.meta.backends).toEqual(['collections', 'memories', 'source_code', 'commits', 'sessions', 'docs']);
      expect(body).not.toHaveProperty('slack');
    });

    it('rejects Slack as an explicit backend', async () => {
      const response = await app.inject({ method: 'GET', url: '/api/search?q=widget&backends=slack' });
      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.payload).error).toContain('slack');
    });
  });

  describe('ordering parity', () => {
    it('returns identical ordering and scores for the same scope', async () => {
      stubChunks = [chunk('doohickey-ref', 0.80), chunk('widget-gamma', 0.60)];

      const { unified, hybrid } = await bothPaths('widget');

      expect(handlesOf(unified)).toEqual(handlesOf(hybrid));
      // Fusion is deterministic, so scores match exactly, not approximately.
      expect(unified.memories.map((m: any) => m.score))
        .toEqual(hybrid.memories.map((m: any) => m.score));
      expect(handlesOf(unified).length).toBeGreaterThan(1);
    });

    it('recovers a memory only semantic retrieval found, in both paths', async () => {
      stubChunks = [chunk('doohickey-ref', 0.9)];

      const { unified, hybrid } = await bothPaths('widget');

      expect(handlesOf(unified)).toContain('doohickey-ref');
      expect(handlesOf(hybrid)).toContain('doohickey-ref');
      expect(handlesOf(unified)).toEqual(handlesOf(hybrid));
    });

    it('recovers a fallback-only match in both paths', async () => {
      // `widg` matches nothing strictly — the strict lexeme is `widget` — so
      // only per-token prefix expansion finds these. The leg previously ran no
      // fallback at all and returned nothing here.
      stubChunks = [];

      const { unified, hybrid } = await bothPaths('widg');

      expect(handlesOf(unified).length).toBeGreaterThan(0);
      expect(handlesOf(unified)).toEqual(handlesOf(hybrid));
    });

    it('agrees on an exact identifier, without any semantic call', async () => {
      stubChunks = [chunk('doohickey-ref', 0.99)];

      const { unified, hybrid } = await bothPaths('widget-alpha');

      expect(handlesOf(unified)[0]).toBe('widget-alpha');
      expect(handlesOf(unified)).toEqual(handlesOf(hybrid));
      // A direct lookup skips semantic work entirely, on both paths.
      expect(collectionCalls.queryWithEmbedding).toBe(0);
      expect(collectionCalls.query).toBe(0);
      // And no embedding either — see the dedicated cases below. Asserting only
      // the collection calls left the sidecar round trip invisible.
      expect(collectionCalls.embed).toBe(0);
    });
  });

  describe('an exact identifier suppresses the shared embed', () => {
    /**
     * The short circuit must be decided BEFORE the shared embedding is computed.
     * Resolving it afterwards means a direct handle lookup — answerable from SQL
     * alone — still pays a sidecar round trip, which on a degraded sidecar was
     * measured at 2.8-7.3 seconds for a query needing none of it.
     *
     * The suppression is scoped: it may only skip the embed when no OTHER vector
     * backend needs it.
     */
    it('does not embed at all when memories is the only backend', async () => {
      stubChunks = [chunk('doohickey-ref', 0.99)];

      const res = await app.inject({
        method: 'GET',
        url: '/api/search?q=widget-alpha&backends=memories&project=uni&limit=10',
      });
      const body = JSON.parse(res.payload);

      expect(collectionCalls.embed).toBe(0);
      expect(collectionCalls.query).toBe(0);
      expect(collectionCalls.queryWithEmbedding).toBe(0);
      // The exact match is still returned, first.
      expect(handlesOf(body)[0]).toBe('widget-alpha');
    });

    it('still embeds for another vector backend, without touching memories', async () => {
      // The optimization must not suppress an embedding something else needs.
      stubChunks = [chunk('doohickey-ref', 0.99)];

      const res = await app.inject({
        method: 'GET',
        url: '/api/search?q=widget-alpha&backends=memories,sessions&project=uni&limit=10',
      });
      const body = JSON.parse(res.payload);

      expect(collectionCalls.embed).toBe(1);
      // Memories still ran keyword-only.
      expect(collectionCalls.query).toBe(0);
      expect(collectionCalls.queryWithEmbedding).toBe(0);
      expect(handlesOf(body)[0]).toBe('widget-alpha');
    });

    it('does not embed for a project handle that matches nothing', async () => {
      // A known-missing project returns empty without retrieval, so paying for
      // a shared embed first buys nothing.
      stubChunks = [chunk('doohickey-ref', 0.9)];

      const res = await app.inject({
        method: 'GET', url: '/api/search?q=widget&backends=memories&project=no-such-project&limit=10',
      });
      const body = JSON.parse(res.payload);

      expect(res.statusCode).toBe(200);
      expect(body.memories).toEqual([]);
      expect(collectionCalls.embed).toBe(0);
    });

    it('still embeds for a non-exact memory query', async () => {
      // The suppression is specific to exact identifiers, not a blanket skip.
      stubChunks = [chunk('doohickey-ref', 0.9)];

      await app.inject({
        method: 'GET', url: '/api/search?q=widget&backends=memories&project=uni&limit=10',
      });

      expect(collectionCalls.embed).toBe(1);
      expect(collectionCalls.queryWithEmbedding).toBeGreaterThan(0);
    });
  });

  describe('hidden projects', () => {
    it('excludes a high-ranked hidden semantic candidate from both paths', async () => {
      await add(hiddenProjectId, 'hidden-widget', 'Hidden widget', 'Widget notes, hidden.');
      // The setting is a comma-separated handle list, not JSON.
      await client.query(
        `INSERT INTO settings (key, value, value_type) VALUES ('projects.hidden', $1, 'string')
         ON CONFLICT (key) DO UPDATE SET value = $1`,
        ['uni-hidden'],
      );
      // Ranked highest, so a missing predicate surfaces it immediately.
      stubChunks = [chunk('hidden-widget', 0.99), chunk('doohickey-ref', 0.70)];

      const eq = encodeURIComponent('widget');
      const u = JSON.parse((await app.inject({
        method: 'GET', url: `/api/search?q=${eq}&backends=memories&limit=10`,
      })).payload);
      const h = JSON.parse((await app.inject({
        method: 'GET', url: `/api/memories?q=${eq}&mode=hybrid&limit=10&compact=true`,
      })).payload);

      expect(handlesOf(u)).not.toContain('hidden-widget');
      expect(handlesOf(h)).not.toContain('hidden-widget');
      // The in-scope semantic-only memory IS recovered, so the exclusion is not
      // merely "semantic returned nothing".
      expect(handlesOf(u)).toContain('doohickey-ref');
    });

    it('excludes a hidden strict lexical hit', async () => {
      await add(hiddenProjectId, 'hidden-widget', 'Hidden widget', 'Widget notes, hidden.');
      // The setting is a comma-separated handle list, not JSON.
      await client.query(
        `INSERT INTO settings (key, value, value_type) VALUES ('projects.hidden', $1, 'string')
         ON CONFLICT (key) DO UPDATE SET value = $1`,
        ['uni-hidden'],
      );
      stubChunks = [];

      const u = JSON.parse((await app.inject({
        method: 'GET', url: `/api/search?q=widget&backends=memories&limit=10`,
      })).payload);

      expect(handlesOf(u)).not.toContain('hidden-widget');
      expect(handlesOf(u)).toContain('widget-alpha');
    });
  });

  describe('embed-once', () => {
    it('reuses the single shared vector and never embeds again', async () => {
      stubChunks = [chunk('doohickey-ref', 0.8)];

      await app.inject({
        method: 'GET', url: '/api/search?q=widget&backends=memories&project=uni&limit=10',
      });

      // Exactly one embed, by the shared fan-out — not by the memories leg.
      expect(collectionCalls.embed).toBe(1);
      expect(collectionCalls.query).toBe(0);
      expect(collectionCalls.queryWithEmbedding).toBeGreaterThan(0);
      // And it received THAT vector, not one of its own.
      for (const e of embeddingsSeen) expect(e).toEqual(SHARED_VECTOR);
    });

    it('runs keyword-only when the shared embed failed, with no retry', async () => {
      // `undefined` must not mean both "not attempted" and "attempt failed":
      // the adapter treats an absent embedding as permission to embed the text
      // itself, which would be a second sidecar call.
      sharedEmbedError = new Error('sidecar unreachable');
      stubChunks = [chunk('doohickey-ref', 0.9)];

      const res = await app.inject({
        method: 'GET', url: '/api/search?q=widget&backends=memories&project=uni&limit=10',
      });
      const body = JSON.parse(res.payload);

      expect(res.statusCode).toBe(200);
      expect(collectionCalls.query).toBe(0);
      expect(collectionCalls.queryWithEmbedding).toBe(0);
      // Keyword results still come back.
      expect(handlesOf(body).length).toBeGreaterThan(0);
      // And the semantic-only memory does not, because semantic never ran.
      expect(handlesOf(body)).not.toContain('doohickey-ref');
      expect(body.meta.errors.some((e: string) => e.startsWith('embed:'))).toBe(true);
    });
  });

  describe('planning does not serialize the fan-out', () => {
    it('runs other backends to completion while scope preparation is blocked', async () => {
      // The full isolation property, not just embed ordering. Scope preparation
      // blocks on a gate that is released ONLY after the sessions backend has
      // actually done work — so a handler that awaits preparation before
      // launching sessions cannot pass, it deadlocks and the race reports it.
      //
      // Proving the embed started is not enough: the embed can run early while
      // every other backend still queues behind memory preparation.
      let release: () => void = () => {};
      hiddenLookupGate = new Promise<void>((r) => { release = r; });

      const pending = app.inject({
        method: 'GET',
        url: '/api/search?q=widget&backends=memories,sessions&project=uni&limit=10',
      });

      try {
        const sessionsRan = await Promise.race([
          (async () => {
            for (let i = 0; i < 200; i++) {
              if (sessionsCalls > 0) return true;
              await new Promise((r) => setTimeout(r, 5));
            }
            return false;
          })(),
          // If the request completes first, sessions necessarily waited.
          pending.then(() => false),
        ]);

        expect(sessionsRan, 'sessions must run while scope preparation is still pending')
          .toBe(true);
        expect(collectionCalls.embed).toBeGreaterThan(0);
      } finally {
        // Released here so a failed assertion cannot strand the request.
        release();
      }

      const res = await pending;
      expect(res.statusCode).toBe(200);
      expect(phaseOrder).toContain('scope:start');
      expect(phaseOrder).toContain('embed:start');
    });

    it('memories-only still defers the embed decision to the verdict', async () => {
      // The concurrency change must not re-introduce an embed for an exact
      // identifier, which needs only SQL.
      const res = await app.inject({
        method: 'GET',
        url: '/api/search?q=widget-alpha&backends=memories&project=uni&limit=10',
      });

      expect(res.statusCode).toBe(200);
      expect(collectionCalls.embed).toBe(0);
    });
  });

  describe('backend isolation', () => {
    it('keeps other backends running when memory preparation fails', async () => {
      // All memory-leg DB work used to sit inside the per-backend catch, so a
      // failure recorded a `memories:` error and left the rest of the fan-out to
      // answer. Preparing the scope early must not trade that away for a
      // top-level 500 that loses every healthy backend.
      hiddenLookupError = new Error('settings table unavailable');

      const res = await app.inject({
        method: 'GET',
        url: '/api/search?q=widget&backends=memories,sessions&project=uni&limit=10',
      });
      const body = JSON.parse(res.payload);

      expect(res.statusCode).toBe(200);
      expect(body.memories).toEqual([]);
      expect(body.meta.errors.some((e: string) => e.startsWith('memories:'))).toBe(true);
      // The other backend actually ran, rather than the response merely being
      // well-shaped.
      expect(sessionsCalls).toBeGreaterThan(0);
      expect(body.meta.backends).toContain('sessions');
    });
  });

  describe('degradation is visible', () => {
    it('reports a degraded semantic leg through meta.errors', async () => {
      // Otherwise the caller sees an apparently healthy, complete answer and
      // concludes the corpus holds nothing rather than that retrieval failed.
      stubError = new SemanticUnavailableError();
      stubChunks = [chunk('doohickey-ref', 0.9)];

      const res = await app.inject({
        method: 'GET', url: '/api/search?q=widget&backends=memories&project=uni&limit=10',
      });
      const body = JSON.parse(res.payload);

      expect(res.statusCode).toBe(200);
      expect(handlesOf(body).length).toBeGreaterThan(0);
      const note = body.meta.errors.find((e: string) => e.startsWith('memories:'));
      expect(note).toBeTruthy();
      expect(note).toContain('semantic unavailable');
      // Bounded reason only — never raw infrastructure text.
      expect(note).not.toContain('Error:');
    });

    it('reports nothing extra on a healthy search', async () => {
      stubChunks = [chunk('doohickey-ref', 0.8)];

      const res = await app.inject({
        method: 'GET', url: '/api/search?q=widget&backends=memories&project=uni&limit=10',
      });
      const body = JSON.parse(res.payload);

      expect(body.meta.errors.filter((e: string) => e.startsWith('memories:'))).toEqual([]);
    });
  });

  describe('response shape is preserved', () => {
    it('keeps the documented MemoryResult fields', async () => {
      stubChunks = [chunk('doohickey-ref', 0.8)];

      const res = await app.inject({
        method: 'GET', url: '/api/search?q=widget&backends=memories&project=uni&limit=10',
      });
      const m = JSON.parse(res.payload).memories[0];

      expect(m).toMatchObject({
        id: expect.any(String),
        project_handle: 'uni',
        handle: expect.any(String),
        title: expect.any(String),
        type: expect.any(String),
        status: expect.any(String),
        content_excerpt: expect.any(String),
        score: expect.any(Number),
      });
      expect(['keyword', 'semantic']).toContain(m.mode);
    });

    it('reports semantic-only finds with mode=semantic', async () => {
      stubChunks = [chunk('doohickey-ref', 0.9)];

      const res = await app.inject({
        method: 'GET', url: '/api/search?q=widget&backends=memories&project=uni&limit=10',
      });
      const hit = JSON.parse(res.payload).memories.find((m: any) => m.handle === 'doohickey-ref');

      expect(hit.mode).toBe('semantic');
    });
  });
});
