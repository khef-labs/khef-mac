import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { setupTestDb, TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import projectRoutes from '../../src/routes/projects';
import projectMemoryRoutes from '../../src/routes/project-memories';
import {
  hybridMemorySearch,
  shouldShortCircuitForIdentifier,
  exactIdentifierSearchMeta,
  SemanticModeUnavailableError,
  SEMANTIC_DEADLINE_MS,
} from '../../src/services/hybrid-memory-search';
import {
  SemanticUnavailableError,
  isSemanticInfrastructureFailure,
  withSemanticAvailability,
} from '../../src/services/memory-semantic-candidates';
import { TransientEmbedError } from '@khef/kvec';
import type { SemanticCandidateResult } from '../../src/services/memory-semantic-candidates';

/**
 * Hybrid orchestration: concurrency, the exact-identifier short circuit, count
 * semantics, and the degradation contract.
 *
 * Fusion arithmetic is covered exhaustively in tests/unit/rank-fusion.test.ts.
 * What needs a database here is the identifier preflight (it runs real SQL
 * against the filter snapshot) and the end-to-end shape of a request.
 *
 * The semantic leg is always injected. No test may depend on the embed sidecar:
 * a degradation suite that needs a live model to prove degradation works is
 * exactly backwards.
 */
describe('Hybrid memory search', () => {
  let app: FastifyInstance;
  let client: Client;
  let projectId: string;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    await setupTestDb();
    app = Fastify();
    app.register(projectRoutes, { prefix: '/api/projects' });
    app.register(projectMemoryRoutes, { prefix: '/api/projects/:projectId/memories' });
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
  });

  afterAll(async () => {
    await client.end();
    await app.close();
  });

  const add = async (handle: string, title: string, content: string, type = 'context') => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/memories`,
      payload: { handle, title, content, type, ...(['context', 'pattern', 'commands'].includes(type) ? { parent_type: 'knowledge' } : {}) },
    });
    expect(res.statusCode).toBe(201);
    ids[handle] = JSON.parse(res.payload).memory.id;
    return ids[handle];
  };

  beforeEach(async () => {
    await client.query('TRUNCATE projects CASCADE');
    for (const k of Object.keys(ids)) delete ids[k];
    const r = await app.inject({
      method: 'POST', url: '/api/projects', payload: { handle: 'hyb', name: 'Hybrid' },
    });
    projectId = JSON.parse(r.payload).project.id;

    lastLexicalLimit = null;
    await add('alpha-note', 'Alpha', 'Alpha content.');
    await add('beta-note', 'Beta', 'Beta content.');
    await add('gamma-note', 'Gamma', 'Gamma content.');
  });

  /** A fixed semantic result with the given handles in rank order. */
  const semanticStub = (
    handles: string[],
    over: Partial<SemanticCandidateResult> = {},
  ) => async (): Promise<SemanticCandidateResult> => ({
    candidates: handles.map((h, i) => ({
      memoryId: ids[h],
      rawSimilarity: 0.9 - i * 0.05,
      adjustedScore: 0.9 - i * 0.05,
      authority: 1,
      chunkHits: 1,
    })),
    sourceExhausted: true,
    candidateWindowFilled: false,
    fetchLimitReached: false,
    chunkWindowDepth: 10,
    chunksReturned: handles.length,
    uniqueMemoriesSeen: handles.length,
    rounds: 1,
    ...over,
  });

  /** Records the limit the service requested, so the fixed-window contract can
   *  be asserted rather than assumed. */
  let lastLexicalLimit: number | null = null;

  const lexicalStub = (handles: string[], exhausted = true) =>
    async (o: { limit: number }) => {
      lastLexicalLimit = o.limit;
      return { rankedIds: handles.map((h) => ids[h]), exhausted };
    };

  const handlesOf = (memoryIds: string[]) =>
    memoryIds.map((id) => Object.keys(ids).find((h) => ids[h] === id));

  describe('fusion across both legs', () => {
    it('returns results found by either source', async () => {
      const out = await hybridMemorySearch({
        requestedMode: 'hybrid', q: 'content', limit: 10, offset: 0,
        filterClause: '', filterParams: [],
        runLexical: lexicalStub(['alpha-note']),
        runSemantic: semanticStub(['beta-note']),
      });

      expect(handlesOf(out.memoryIds).sort()).toEqual(['alpha-note', 'beta-note']);
      expect(out.searchMeta.executed_mode).toBe('hybrid');
      expect(out.searchMeta.degraded).toBe(false);
    });

    it('recovers a memory only semantic retrieval found', async () => {
      // The vocabulary-mismatch case: the keyword leg misses it entirely
      // because the query shares no stem with the document.
      const out = await hybridMemorySearch({
        requestedMode: 'hybrid', q: 'unrelated wording', limit: 10, offset: 0,
        filterClause: '', filterParams: [],
        runLexical: lexicalStub([]),
        runSemantic: semanticStub(['gamma-note']),
      });

      expect(handlesOf(out.memoryIds)).toEqual(['gamma-note']);
    });

    it('ranks a memory both sources found above one either found alone', async () => {
      const out = await hybridMemorySearch({
        requestedMode: 'hybrid', q: 'content', limit: 10, offset: 0,
        filterClause: '', filterParams: [],
        runLexical: lexicalStub(['alpha-note', 'beta-note']),
        runSemantic: semanticStub(['gamma-note', 'beta-note']),
      });

      expect(handlesOf(out.memoryIds)[0]).toBe('beta-note');
    });

    it('runs both legs concurrently rather than in sequence', async () => {
      // Each leg sleeps 150ms. Sequential execution takes >= 300ms.
      const slow = <T>(v: T, ms: number) =>
        new Promise<T>((r) => setTimeout(() => r(v), ms));

      const started = Date.now();
      await hybridMemorySearch({
        requestedMode: 'hybrid', q: 'content', limit: 10, offset: 0,
        filterClause: '', filterParams: [],
        runLexical: () => slow({ rankedIds: [ids['alpha-note']], exhausted: true }, 150),
        runSemantic: async () => slow(await semanticStub(['beta-note'])(), 150),
      });
      const elapsed = Date.now() - started;

      expect(elapsed).toBeLessThan(280);
    });
  });

  describe('exact-identifier short circuit', () => {
    it('reports an exact handle as a short-circuit candidate', async () => {
      // The short circuit is the CALLER's to act on: it serves the request from
      // its own keyword path, which preserves the keyword count and pagination
      // contract. The service recreating pagination over a bounded candidate
      // window capped total_count at the window size and dropped deeper pages.
      const should = await shouldShortCircuitForIdentifier({
        q: 'alpha-note', filterClause: '', filterParams: [],
      });
      expect(should).toBe(true);

      const meta = exactIdentifierSearchMeta('hybrid');
      expect(meta).toMatchObject({
        requested_mode: 'hybrid',
        executed_mode: 'keyword',
        degraded: false,
        exact_identifier_short_circuit: true,
      });
    });

    it('does not report a short circuit for ordinary prose', async () => {
      const should = await shouldShortCircuitForIdentifier({
        q: 'alpha content', filterClause: '', filterParams: [],
      });
      expect(should).toBe(false);
    });

    it('runs NO preflight of its own, even when q is an exact handle', async () => {
      // Ownership is the caller's, and unambiguously so. An internal preflight
      // could only produce a tier ordering over a bounded candidate window —
      // which still breaks the exact count/pagination contract — so it would
      // look like a safety net while returning the wrong answer. Its absence is
      // what makes a caller's omission visible instead of silent.
      let semanticCalled = false;
      const out = await hybridMemorySearch({
        requestedMode: 'hybrid', q: 'alpha-note', limit: 10, offset: 0,
        filterClause: '', filterParams: [],
        runLexical: lexicalStub(['beta-note', 'alpha-note']),
        runSemantic: async () => { semanticCalled = true; return semanticStub(['gamma-note'])(); },
      });

      // Semantic work happened: nothing short-circuited internally.
      expect(semanticCalled).toBe(true);
      expect(out.searchMeta.exact_identifier_short_circuit).toBeUndefined();
    });

    it('orders caller-supplied exact ids above everything else', async () => {
      // The tier still applies when a caller passes ids explicitly — the
      // supported way to get tier ordering without a short circuit.
      const out = await hybridMemorySearch({
        requestedMode: 'hybrid', q: 'alpha content', limit: 10, offset: 0,
        filterClause: '', filterParams: [],
        exactIdentifierIds: [ids['alpha-note']],
        runLexical: lexicalStub(['beta-note', 'gamma-note']),
        runSemantic: semanticStub(['gamma-note']),
      });

      expect(handlesOf(out.memoryIds)[0]).toBe('alpha-note');
    });

    it('does NOT short-circuit when the filter excludes the matched memory', async () => {
      let semanticCalled = false;
      await hybridMemorySearch({
        requestedMode: 'hybrid', q: 'alpha-note', limit: 10, offset: 0,
        // A predicate matching nothing: the exact handle is ineligible.
        filterClause: 'm.handle = $1 AND ', filterParams: ['beta-note'],
        runLexical: lexicalStub([]),
        runSemantic: async () => { semanticCalled = true; return semanticStub(['gamma-note'])(); },
      });

      expect(semanticCalled).toBe(true);
    });

    it('places a caller-supplied exact match first even when fusion scores it lower', async () => {
      // Ids come from the caller's preflight; the service does not probe.
      const out = await hybridMemorySearch({
        requestedMode: 'hybrid', q: 'gamma-note', limit: 10, offset: 0,
        filterClause: '', filterParams: [],
        exactIdentifierIds: [ids['gamma-note']],
        runLexical: lexicalStub(['alpha-note', 'beta-note', 'gamma-note']),
        runSemantic: semanticStub([]),
      });

      expect(handlesOf(out.memoryIds)[0]).toBe('gamma-note');
    });
  });

  describe('degradation', () => {
    it('degrades to keyword when the semantic leg stalls, within the deadline', async () => {
      // The concrete timing assertion the plan requires. The semantic adapter
      // is stalled rather than slow-but-real, so this is deterministic in CI.
      // The upper bound is the configured deadline plus scheduling margin.
      // A stalled adapter must degrade promptly instead of inheriting the
      // much longer MCP tool deadline.
      const started = Date.now();
      const out = await hybridMemorySearch({
        requestedMode: 'hybrid', q: 'content', limit: 10, offset: 0,
        filterClause: '', filterParams: [],
        runLexical: lexicalStub(['alpha-note']),
        runSemantic: () => new Promise(() => {}), // never settles
      });
      const elapsed = Date.now() - started;

      expect(elapsed).toBeLessThanOrEqual(SEMANTIC_DEADLINE_MS + 300);
      expect(elapsed).toBeGreaterThanOrEqual(SEMANTIC_DEADLINE_MS - 50);
      expect(out.searchMeta).toMatchObject({
        requested_mode: 'hybrid',
        executed_mode: 'keyword',
        degraded: true,
        reason: 'semantic_timeout',
      });
      expect(handlesOf(out.memoryIds)).toEqual(['alpha-note']);
    });

    it('degrades when the semantic backend is unavailable', async () => {
      const out = await hybridMemorySearch({
        requestedMode: 'hybrid', q: 'content', limit: 10, offset: 0,
        filterClause: '', filterParams: [],
        runLexical: lexicalStub(['alpha-note']),
        runSemantic: async () => { throw new SemanticUnavailableError(); },
      });

      expect(out.searchMeta).toMatchObject({
        executed_mode: 'keyword', degraded: true, reason: 'semantic_unavailable',
      });
      expect(handlesOf(out.memoryIds)).toEqual(['alpha-note']);
    });

    it('does NOT swallow a programming error as degradation', async () => {
      // The critical negative. A TypeError from our own code must surface. If
      // it degraded instead, a broken hybrid search would look like a healthy
      // keyword search forever.
      await expect(
        hybridMemorySearch({
          requestedMode: 'hybrid', q: 'content', limit: 10, offset: 0,
          filterClause: '', filterParams: [],
          runLexical: lexicalStub(['alpha-note']),
          runSemantic: async () => { throw new TypeError('cannot read property of undefined'); },
        }),
      ).rejects.toThrow(TypeError);
    });

    it('does NOT swallow a SQL error as degradation', async () => {
      const sqlError = Object.assign(new Error('column does not exist'), { code: '42703' });
      await expect(
        hybridMemorySearch({
          requestedMode: 'hybrid', q: 'content', limit: 10, offset: 0,
          filterClause: '', filterParams: [],
          runLexical: lexicalStub(['alpha-note']),
          runSemantic: async () => { throw sqlError; },
        }),
      ).rejects.toThrow('column does not exist');
    });

    it('lets a lexical-leg failure surface rather than degrading', async () => {
      // Degradation covers the SEMANTIC leg only. Keyword is the fallback, so
      // it failing has nothing to fall back to.
      await expect(
        hybridMemorySearch({
          requestedMode: 'hybrid', q: 'content', limit: 10, offset: 0,
          filterClause: '', filterParams: [],
          runLexical: async () => { throw new Error('lexical exploded'); },
          runSemantic: semanticStub(['alpha-note']),
        }),
      ).rejects.toThrow('lexical exploded');
    });

    it('marks a degraded count inexact even when both stubs claim exhaustion', async () => {
      const out = await hybridMemorySearch({
        requestedMode: 'hybrid', q: 'content', limit: 10, offset: 0,
        filterClause: '', filterParams: [],
        runLexical: lexicalStub(['alpha-note'], true),
        runSemantic: async () => { throw new SemanticUnavailableError(); },
      });

      // The semantic leg contributed nothing, so the union cannot be complete.
      expect(out.totalCountIsExact).toBe(false);
      expect(out.hasMore).toBe(true);
    });

    it('reports no degradation on a healthy request', async () => {
      const out = await hybridMemorySearch({
        requestedMode: 'hybrid', q: 'content', limit: 10, offset: 0,
        filterClause: '', filterParams: [],
        runLexical: lexicalStub(['alpha-note']),
        runSemantic: semanticStub(['beta-note']),
      });

      expect(out.searchMeta.degraded).toBe(false);
      expect(out.searchMeta).not.toHaveProperty('reason');
    });
  });

  describe('production unavailability classification', () => {
    it('treats the real kvec TransientEmbedError as unavailability', async () => {
      // The degradation path is worthless if nothing in production throws the
      // type it keys on. Asserted against the actual exported class.
      expect(isSemanticInfrastructureFailure(new TransientEmbedError('sidecar down'))).toBe(true);
    });

    it('treats the documented structural marker as unavailability', async () => {
      // `transient === true` is kvec's documented marker and survives a
      // duplicated dependency, where instanceof would not.
      expect(isSemanticInfrastructureFailure(Object.assign(new Error('x'), { transient: true })))
        .toBe(true);
    });

    it('treats a refused sidecar connection as unavailability', async () => {
      expect(isSemanticInfrastructureFailure(Object.assign(new Error('connect'), { code: 'ECONNREFUSED' })))
        .toBe(true);
    });

    it('does NOT treat a programming or SQL error as unavailability', async () => {
      expect(isSemanticInfrastructureFailure(new TypeError('undefined is not a function'))).toBe(false);
      expect(isSemanticInfrastructureFailure(Object.assign(new Error('bad column'), { code: '42703' })))
        .toBe(false);
    });

    it('translates a transient embed failure into SemanticUnavailableError', async () => {
      await expect(
        withSemanticAvailability(async () => { throw new TransientEmbedError('sidecar down'); }),
      ).rejects.toBeInstanceOf(SemanticUnavailableError);
    });

    it('lets an unrecognized failure through withSemanticAvailability unchanged', async () => {
      await expect(
        withSemanticAvailability(async () => { throw new TypeError('real bug'); }),
      ).rejects.toBeInstanceOf(TypeError);
    });

    it('degrades a hybrid request when the real transient error reaches it', async () => {
      const out = await hybridMemorySearch({
        requestedMode: 'hybrid', q: 'content', limit: 10, offset: 0,
        filterClause: '', filterParams: [],
        runLexical: lexicalStub(['alpha-note']),
        runSemantic: () => withSemanticAvailability(async () => {
          throw new TransientEmbedError('embed server failing under load');
        }),
      });

      expect(out.searchMeta).toMatchObject({
        executed_mode: 'keyword', degraded: true, reason: 'semantic_unavailable',
      });
    });
  });

  describe('semantic-only mode has no keyword fallback', () => {
    it('raises rather than claiming keyword execution on timeout', async () => {
      // mode=semantic never runs a lexical query, so reporting
      // executed_mode 'keyword' would be a false claim and an empty result
      // would present a failure as a legitimate answer.
      let lexicalCalled = false;
      await expect(
        hybridMemorySearch({
          requestedMode: 'semantic', q: 'content', limit: 10, offset: 0,
          filterClause: '', filterParams: [],
          runLexical: async () => { lexicalCalled = true; return { rankedIds: [], exhausted: true }; },
          runSemantic: () => new Promise(() => {}),
          semanticDeadlineMs: 120,
        }),
      ).rejects.toBeInstanceOf(SemanticModeUnavailableError);
      expect(lexicalCalled).toBe(false);
    });

    it('raises on unavailability, carrying the reason for route mapping', async () => {
      await expect(
        hybridMemorySearch({
          requestedMode: 'semantic', q: 'content', limit: 10, offset: 0,
          filterClause: '', filterParams: [],
          runLexical: async () => ({ rankedIds: [], exhausted: true }),
          runSemantic: async () => { throw new SemanticUnavailableError(); },
        }),
      ).rejects.toMatchObject({
        name: 'SemanticModeUnavailableError', reason: 'semantic_unavailable',
      });
    });

    it('still degrades hybrid, which does have a keyword leg', async () => {
      const out = await hybridMemorySearch({
        requestedMode: 'hybrid', q: 'content', limit: 10, offset: 0,
        filterClause: '', filterParams: [],
        runLexical: lexicalStub(['alpha-note']),
        runSemantic: async () => { throw new SemanticUnavailableError(); },
      });
      expect(out.searchMeta.degraded).toBe(true);
    });
  });

  describe('fixed lexical candidate window', () => {
    it('requests the candidate depth, not the page size', async () => {
      // Fetching offset+limit per source reintroduces unstable pagination.
      await hybridMemorySearch({
        requestedMode: 'hybrid', q: 'content', limit: 2, offset: 0,
        filterClause: '', filterParams: [],
        candidateDepth: 37,
        runLexical: lexicalStub(['alpha-note']),
        runSemantic: semanticStub(['beta-note']),
      });

      expect(lastLexicalLimit).toBe(37);
    });

    it('requests the candidate depth on the short-circuit path too', async () => {
      await hybridMemorySearch({
        requestedMode: 'hybrid', q: 'alpha-note', limit: 2, offset: 0,
        filterClause: '', filterParams: [],
        candidateDepth: 23,
        runLexical: lexicalStub(['alpha-note']),
        runSemantic: semanticStub([]),
      });

      expect(lastLexicalLimit).toBe(23);
    });

    it('cannot report an exact count when an overlong lexical result was truncated', async () => {
      // A caller that ignores the limit and claims exhaustion would otherwise
      // produce a count asserting the corpus was fully enumerated, while rows
      // were silently discarded here.
      const out = await hybridMemorySearch({
        requestedMode: 'hybrid', q: 'content', limit: 10, offset: 0,
        filterClause: '', filterParams: [],
        candidateDepth: 2,
        runLexical: async () => ({
          rankedIds: [ids['alpha-note'], ids['beta-note'], ids['gamma-note']],
          exhausted: true,
        }),
        runSemantic: semanticStub([], { sourceExhausted: true }),
      });

      expect(out.totalCount).toBe(2);
      expect(out.totalCountIsExact).toBe(false);
      expect(out.hasMore).toBe(true);
    });
  });

  describe('concurrent failure handling', () => {
    it('fails fast on an immediate lexical rejection instead of waiting the deadline', async () => {
      const started = Date.now();
      await expect(
        hybridMemorySearch({
          requestedMode: 'hybrid', q: 'content', limit: 10, offset: 0,
          filterClause: '', filterParams: [],
          runLexical: async () => { throw new Error('lexical exploded'); },
          runSemantic: () => new Promise(() => {}),
          semanticDeadlineMs: 5000,
        }),
      ).rejects.toThrow('lexical exploded');
      // Must not sit behind the stalled semantic leg's deadline.
      expect(Date.now() - started).toBeLessThan(1000);
    });

    it('surfaces an immediate semantic programming error without waiting for lexical', async () => {
      // The decisive case. A semantic TypeError is ALREADY known to be fatal,
      // so blocking on a lexical leg that may never settle hangs a request over
      // an error we could have raised at once. An implementation that awaits
      // lexical unconditionally after a semantic settlement never returns here.
      const started = Date.now();
      await expect(
        hybridMemorySearch({
          requestedMode: 'hybrid', q: 'content', limit: 10, offset: 0,
          filterClause: '', filterParams: [],
          runLexical: () => new Promise(() => {}), // never settles
          runSemantic: async () => { throw new TypeError('immediate semantic bug'); },
          semanticDeadlineMs: 10_000,
        }),
      ).rejects.toThrow('immediate semantic bug');
      expect(Date.now() - started).toBeLessThan(1000);
    });

    it('does not emit an unhandled rejection when lexical fails after a semantic error', async () => {
      // Throwing on the semantic error before the lexical promise is observed
      // leaves its later rejection unhandled, which crashes the process under
      // Node's default policy.
      const unhandled: unknown[] = [];
      const onUnhandled = (e: unknown) => unhandled.push(e);
      process.on('unhandledRejection', onUnhandled);

      try {
        // Asserts the SPECIFIC error: accepting "either" cannot distinguish
        // correct short-circuiting from waiting for the wrong leg.
        await expect(
          hybridMemorySearch({
            requestedMode: 'hybrid', q: 'content', limit: 10, offset: 0,
            filterClause: '', filterParams: [],
            runLexical: () => new Promise((_, rej) =>
              setTimeout(() => rej(new Error('late lexical failure')), 60)),
            runSemantic: async () => { throw new TypeError('immediate semantic bug'); },
          }),
        ).rejects.toThrow('immediate semantic bug');

        await new Promise((r) => setTimeout(r, 150));
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    it('still awaits lexical when the semantic leg merely degrades', async () => {
      // Unavailability is NOT fatal in hybrid mode, so the lexical leg must
      // still be awaited for the fallback rather than short-circuited.
      const out = await hybridMemorySearch({
        requestedMode: 'hybrid', q: 'content', limit: 10, offset: 0,
        filterClause: '', filterParams: [],
        runLexical: () => new Promise((res) =>
          setTimeout(() => res({ rankedIds: [ids['alpha-note']], exhausted: true }), 80)),
        runSemantic: async () => { throw new SemanticUnavailableError(); },
      });

      expect(handlesOf(out.memoryIds)).toEqual(['alpha-note']);
      expect(out.searchMeta.reason).toBe('semantic_unavailable');
    });

    it('converts a synchronous throw from a callback into a rejection', async () => {
      await expect(
        hybridMemorySearch({
          requestedMode: 'hybrid', q: 'content', limit: 10, offset: 0,
          filterClause: '', filterParams: [],
          runLexical: (() => { throw new Error('sync lexical throw'); }) as any,
          runSemantic: semanticStub(['beta-note']),
        }),
      ).rejects.toThrow('sync lexical throw');
    });

    it('does not strand the other leg when a callback throws synchronously', async () => {
      // The reason the sync guard matters. runSemantic is created AFTER
      // runLexical; if it throws inline, it escapes before settle() attaches a
      // rejection handler to the lexical promise, and the lexical leg's later
      // rejection becomes an unhandled rejection that crashes the process.
      //
      // Verified in isolation that an unguarded sync throw does exactly this.
      const unhandled: unknown[] = [];
      const onUnhandled = (e: unknown) => unhandled.push(e);
      process.on('unhandledRejection', onUnhandled);

      try {
        await expect(
          hybridMemorySearch({
            requestedMode: 'hybrid', q: 'content', limit: 10, offset: 0,
            filterClause: '', filterParams: [],
            runLexical: () => new Promise((_, rej) =>
              setTimeout(() => rej(new Error('late lexical failure')), 50)),
            runSemantic: (() => { throw new TypeError('sync semantic throw'); }) as any,
          }),
        ).rejects.toThrow();

        await new Promise((r) => setTimeout(r, 150));
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    it('surfaces the lexical failure in preference to a concurrent semantic one', async () => {
      // Lexical is the fallback, so its failure is the more fundamental one and
      // must not be masked.
      await expect(
        hybridMemorySearch({
          requestedMode: 'hybrid', q: 'content', limit: 10, offset: 0,
          filterClause: '', filterParams: [],
          runLexical: async () => { throw new Error('lexical exploded'); },
          runSemantic: async () => { throw new TypeError('semantic bug'); },
        }),
      ).rejects.toThrow('lexical exploded');
    });
  });

  describe('pagination and count semantics', () => {
    it('pages the fused window rather than each source', async () => {
      const out1 = await hybridMemorySearch({
        requestedMode: 'hybrid', q: 'content', limit: 2, offset: 0,
        filterClause: '', filterParams: [],
        runLexical: lexicalStub(['alpha-note', 'beta-note', 'gamma-note']),
        runSemantic: semanticStub(['gamma-note']),
      });
      const out2 = await hybridMemorySearch({
        requestedMode: 'hybrid', q: 'content', limit: 2, offset: 2,
        filterClause: '', filterParams: [],
        runLexical: lexicalStub(['alpha-note', 'beta-note', 'gamma-note']),
        runSemantic: semanticStub(['gamma-note']),
      });

      expect(out1.memoryIds).toHaveLength(2);
      expect(out2.memoryIds).toHaveLength(1);
      // No overlap: a result cannot appear on two pages.
      expect(out1.memoryIds.filter((id) => out2.memoryIds.includes(id))).toEqual([]);
      expect(out1.totalCount).toBe(3);
    });

    it('is exact only when both sources are exhausted', async () => {
      const exact = await hybridMemorySearch({
        requestedMode: 'hybrid', q: 'content', limit: 10, offset: 0,
        filterClause: '', filterParams: [],
        runLexical: lexicalStub(['alpha-note'], true),
        runSemantic: semanticStub(['beta-note'], { sourceExhausted: true }),
      });
      expect(exact.totalCountIsExact).toBe(true);
      expect(exact.hasMore).toBe(false);
    });

    it('is inexact when the semantic source filled its window without exhausting', async () => {
      // candidateWindowFilled is NOT exhaustion. Deriving exactness from the
      // wrong flag would claim a complete count while candidates remain.
      const out = await hybridMemorySearch({
        requestedMode: 'hybrid', q: 'content', limit: 10, offset: 0,
        filterClause: '', filterParams: [],
        runLexical: lexicalStub(['alpha-note'], true),
        runSemantic: semanticStub(['beta-note'], {
          sourceExhausted: false, candidateWindowFilled: true,
        }),
      });

      expect(out.totalCountIsExact).toBe(false);
      expect(out.hasMore).toBe(true);
    });

    it('is inexact when the lexical source was not exhausted', async () => {
      const out = await hybridMemorySearch({
        requestedMode: 'hybrid', q: 'content', limit: 10, offset: 0,
        filterClause: '', filterParams: [],
        runLexical: lexicalStub(['alpha-note'], false),
        runSemantic: semanticStub(['beta-note'], { sourceExhausted: true }),
      });

      expect(out.totalCountIsExact).toBe(false);
    });
  });

  describe('mode selection', () => {
    it('semantic mode runs no lexical leg', async () => {
      let lexicalCalled = false;
      const out = await hybridMemorySearch({
        requestedMode: 'semantic', q: 'content', limit: 10, offset: 0,
        filterClause: '', filterParams: [],
        runLexical: async () => { lexicalCalled = true; return { rankedIds: [], exhausted: true }; },
        runSemantic: semanticStub(['beta-note']),
      });

      expect(lexicalCalled).toBe(false);
      expect(handlesOf(out.memoryIds)).toEqual(['beta-note']);
      expect(out.searchMeta.executed_mode).toBe('semantic');
    });

    it('keyword mode runs no semantic leg', async () => {
      let semanticCalled = false;
      const out = await hybridMemorySearch({
        requestedMode: 'keyword', q: 'content', limit: 10, offset: 0,
        filterClause: '', filterParams: [],
        runLexical: lexicalStub(['alpha-note']),
        runSemantic: async () => { semanticCalled = true; return semanticStub([])(); },
      });

      expect(semanticCalled).toBe(false);
      expect(out.searchMeta.executed_mode).toBe('keyword');
      expect(out.searchMeta.degraded).toBe(false);
    });
  });
});
