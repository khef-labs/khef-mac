import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { setupTestDb, TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import projectRoutes from '../../src/routes/projects';
import projectMemoryRoutes from '../../src/routes/project-memories';
import {
  getSemanticCandidates,
  exactIdentifierPreflight,
  type SemanticChunkSource,
} from '../../src/services/memory-semantic-candidates';

/**
 * Semantic memory candidate adapter.
 *
 * The adapter turns kvec chunk hits into ranked, *eligible* unique memories.
 * Every guard here mirrors one the keyword path already has, because the whole
 * point of the adapter is that a second retrieval strategy cannot reintroduce
 * the filter bypasses commit 928d1465 removed from the first.
 *
 * The chunk source is stubbed throughout. The suite must not require the embed
 * sidecar on port 9100 — a test that silently depends on a live model is a test
 * that fails for reasons unrelated to the code under test.
 */
describe('Semantic candidate adapter', () => {
  let app: FastifyInstance;
  let client: Client;
  let projectId: string;
  let otherProjectId: string;

  /** Handle -> id, for building stub chunk hits against real rows. */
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

  const add = async (
    project: string,
    handle: string,
    title: string,
    content: string,
    type = 'context',
  ) => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/projects/${project}/memories`,
      payload: { handle, title, content, type, ...(['context', 'pattern', 'commands'].includes(type) ? { parent_type: 'knowledge' } : {}) },
    });
    expect(res.statusCode).toBe(201);
    const id = JSON.parse(res.payload).memory.id as string;
    ids[handle] = id;
    return id;
  };

  beforeEach(async () => {
    await client.query('TRUNCATE projects CASCADE');
    for (const k of Object.keys(ids)) delete ids[k];

    const mk = async (handle: string, name: string) => {
      const r = await app.inject({ method: 'POST', url: '/api/projects', payload: { handle, name } });
      return JSON.parse(r.payload).project.id as string;
    };
    projectId = await mk('sem', 'Semantic');
    otherProjectId = await mk('sem-other', 'Semantic Other');

    await add(projectId, 'alpha-note', 'Alpha', 'Alpha content about retrieval.');
    await add(projectId, 'beta-note', 'Beta', 'Beta content about retrieval.');
    await add(otherProjectId, 'gamma-note', 'Gamma', 'Gamma content about retrieval.');
  });

  /**
   * A stubbed chunk source. `chunks` is the full ranked list it would return;
   * it honors `limit` the way kvec does — re-querying from rank 0 with a larger
   * limit, not paging.
   */
  const stubSource = (chunks: Array<{ handle: string; score: number }>): SemanticChunkSource & {
    calls: number[];
    embeddingCalls: number;
    textCalls: number;
  } => {
    const src = {
      calls: [] as number[],
      embeddingCalls: 0,
      textCalls: 0,
      async query(_text: string, opts?: { limit?: number }) {
        src.textCalls++;
        return src._take(opts?.limit ?? 10);
      },
      async queryWithEmbedding(_e: number[], opts?: { limit?: number }) {
        src.embeddingCalls++;
        return src._take(opts?.limit ?? 10);
      },
      _take(limit: number) {
        src.calls.push(limit);
        return chunks.slice(0, limit).map((c) => ({
          score: c.score,
          metadata: { memory_id: ids[c.handle] } as Record<string, unknown>,
        }));
      },
    };
    return src as any;
  };

  const handlesOf = (candidateIds: string[]) =>
    candidateIds.map((id) => Object.keys(ids).find((h) => ids[h] === id));

  describe('chunk deduplication', () => {
    it('collapses many chunks of one memory into a single candidate at max similarity', async () => {
      const source = stubSource([
        { handle: 'alpha-note', score: 0.51 },
        { handle: 'alpha-note', score: 0.62 },
        { handle: 'alpha-note', score: 0.44 },
        { handle: 'beta-note', score: 0.55 },
      ]);

      const out = await getSemanticCandidates({
        q: 'retrieval', limit: 10, source, filterClause: '', filterParams: [],
      });

      expect(out.candidates).toHaveLength(2);
      const alpha = out.candidates.find((c) => c.memoryId === ids['alpha-note'])!;
      expect(alpha.rawSimilarity).toBeCloseTo(0.62, 5);
      expect(alpha.chunkHits).toBe(3);
    });

    it('over-fetches when one memory monopolizes the window', async () => {
      // Twelve chunks, but the first ten all belong to one memory. A single
      // fetch at limit=3 would yield one unique memory where three were asked
      // for. This is the measured chunk-monopoly case.
      const chunks = [
        ...Array.from({ length: 10 }, (_, i) => ({ handle: 'alpha-note', score: 0.9 - i * 0.01 })),
        { handle: 'beta-note', score: 0.6 },
        { handle: 'gamma-note', score: 0.58 },
      ];
      const source = stubSource(chunks);

      const out = await getSemanticCandidates({
        q: 'retrieval', limit: 3, source, filterClause: '', filterParams: [], chunkBatch: 4,
      });

      expect(out.rounds).toBeGreaterThan(1);
      expect(out.candidates).toHaveLength(3);
      expect(out.uniqueMemoriesSeen).toBe(3);
    });

    /**
     * The three stop reasons are independent, and Phase 2 derives
     * total_count_is_exact and has_more from them. Deriving one as the negation
     * of another (the first version computed cappedOut = !sourceExhausted)
     * mislabels the ordinary success case as hitting the cap.
     */
    it('reports source exhaustion when the source runs dry', async () => {
      const source = stubSource([{ handle: 'alpha-note', score: 0.7 }]);

      const out = await getSemanticCandidates({
        q: 'retrieval', limit: 10, source, filterClause: '', filterParams: [], chunkBatch: 5,
      });

      expect(out.sourceExhausted).toBe(true);
      expect(out.fetchLimitReached).toBe(false);
      expect(out.candidateWindowFilled).toBe(false);
    });

    it('reports a filled window WITHOUT claiming the fetch limit was reached', async () => {
      // The ordinary success case: enough eligible memories found early. This
      // must not be reported as hitting the cap.
      const chunks = Array.from({ length: 40 }, (_, i) => ({
        handle: i % 2 === 0 ? 'alpha-note' : 'beta-note',
        score: 0.9 - i * 0.001,
      }));
      const source = stubSource(chunks);

      const out = await getSemanticCandidates({
        q: 'retrieval', limit: 2, source, filterClause: '', filterParams: [], chunkBatch: 10,
      });

      expect(out.candidateWindowFilled).toBe(true);
      expect(out.fetchLimitReached).toBe(false);
      expect(out.sourceExhausted).toBe(false);
    });

    it('reports the fetch limit when the chunk cap stops widening', async () => {
      // Every round returns a full batch, so the source never signals it is
      // done, and too few unique memories exist to fill the window.
      const chunks = Array.from({ length: 200 }, (_, i) => ({
        handle: i % 2 === 0 ? 'alpha-note' : 'beta-note',
        score: 0.9 - i * 0.001,
      }));
      const source = stubSource(chunks);

      const out = await getSemanticCandidates({
        q: 'retrieval', limit: 50, source, filterClause: '', filterParams: [],
        chunkBatch: 10, chunkCap: 30,
      });

      expect(out.fetchLimitReached).toBe(true);
      expect(out.sourceExhausted).toBe(false);
      expect(out.candidateWindowFilled).toBe(false);
      expect(out.chunkWindowDepth).toBeLessThanOrEqual(30);
    });

    it('reports cumulative returned rows, not just the final window depth', async () => {
      // Each round re-queries from rank 0, so rounds at 10 then 20 return 30
      // rows of work while the final window is only 20 deep. Reporting depth as
      // "chunks fetched" understated the cost.
      const chunks = Array.from({ length: 200 }, (_, i) => ({
        handle: i % 2 === 0 ? 'alpha-note' : 'beta-note',
        score: 0.9 - i * 0.001,
      }));
      const source = stubSource(chunks);

      const out = await getSemanticCandidates({
        q: 'retrieval', limit: 50, source, filterClause: '', filterParams: [],
        chunkBatch: 10, chunkCap: 20,
      });

      expect(out.rounds).toBe(2);
      expect(out.chunkWindowDepth).toBe(20);
      expect(out.chunksReturned).toBe(30);
      expect(out.chunksReturned).toBeGreaterThan(out.chunkWindowDepth);
    });

    it('never returns more candidates than the requested limit', async () => {
      // The loop stops once `limit` eligible memories exist, but the final
      // batch can contribute many more. Returning all of them would widen the
      // fixed fusion window Phase 2 depends on.
      await add(projectId, 'delta-note', 'Delta', 'Delta content about retrieval.');
      await add(projectId, 'epsilon-note', 'Epsilon', 'Epsilon content about retrieval.');

      const source = stubSource([
        { handle: 'alpha-note', score: 0.90 },
        { handle: 'beta-note', score: 0.80 },
        { handle: 'delta-note', score: 0.70 },
        { handle: 'epsilon-note', score: 0.60 },
      ]);

      const out = await getSemanticCandidates({
        q: 'retrieval', limit: 2, source, filterClause: '', filterParams: [], chunkBatch: 10,
      });

      expect(out.candidates).toHaveLength(2);
      // The two kept must be the top-ranked ones, not an arbitrary pair.
      expect(handlesOf(out.candidates.map((c) => c.memoryId))).toEqual(['alpha-note', 'beta-note']);
    });
  });

  describe('eligibility is decided in PostgreSQL, not by kvec metadata', () => {
    it('drops candidates excluded by the project filter', async () => {
      const source = stubSource([
        { handle: 'alpha-note', score: 0.8 },
        { handle: 'gamma-note', score: 0.9 },
      ]);

      const out = await getSemanticCandidates({
        q: 'retrieval', limit: 10, source,
        filterClause: 'm.project_id = ANY($1) AND ',
        filterParams: [[projectId]],
      });

      // gamma scores higher but lives in the excluded project.
      expect(handlesOf(out.candidates.map((c) => c.memoryId))).toEqual(['alpha-note']);
    });

    it('drops candidates excluded by a tag filter applied through the snapshot', async () => {
      await app.inject({
        method: 'PATCH', url: `/api/projects/${projectId}/memories/${ids['alpha-note']}`,
        payload: { tags: ['keepme'] },
      });
      const source = stubSource([
        { handle: 'beta-note', score: 0.95 },
        { handle: 'alpha-note', score: 0.40 },
      ]);

      const out = await getSemanticCandidates({
        q: 'retrieval', limit: 10, source,
        filterClause: `EXISTS (SELECT 1 FROM memory_tags mta_f JOIN tags t_f ON mta_f.tag_id = t_f.id
                       WHERE mta_f.memory_id = m.id AND t_f.name = $1) AND `,
        filterParams: ['keepme'],
      });

      expect(handlesOf(out.candidates.map((c) => c.memoryId))).toEqual(['alpha-note']);
    });

    it('drops candidates excluded by a hidden-project exclusion', async () => {
      const source = stubSource([
        { handle: 'gamma-note', score: 0.99 },
        { handle: 'alpha-note', score: 0.30 },
      ]);

      const out = await getSemanticCandidates({
        q: 'retrieval', limit: 10, source,
        filterClause: 'm.project_id <> ALL($1) AND ',
        filterParams: [[otherProjectId]],
      });

      expect(handlesOf(out.candidates.map((c) => c.memoryId))).toEqual(['alpha-note']);
    });

    it('honors a knowledge-family type expansion', async () => {
      await add(projectId, 'plan-note', 'Planning', 'A plan, not knowledge.', 'plan');
      const family = await client.query<{ id: string }>(
        `SELECT id FROM memory_types WHERE name = 'knowledge' OR parent_id =
           (SELECT id FROM memory_types WHERE name = 'knowledge')`,
      );

      const source = stubSource([
        { handle: 'plan-note', score: 0.99 },
        { handle: 'alpha-note', score: 0.31 },
      ]);

      const out = await getSemanticCandidates({
        q: 'retrieval', limit: 10, source,
        filterClause: 'm.memory_type_id = ANY($1) AND ',
        filterParams: [family.rows.map((r) => r.id)],
      });

      // alpha-note is a context (a knowledge child); plan-note is not.
      expect(handlesOf(out.candidates.map((c) => c.memoryId))).toEqual(['alpha-note']);
    });

    it('keeps widening past ineligible candidates instead of reporting none', async () => {
      // The first batch is entirely ineligible. Stopping there would report "no
      // eligible semantic result" while an eligible one sits just past the
      // window — the distinction the plan requires be preserved.
      const chunks = [
        ...Array.from({ length: 6 }, (_, i) => ({ handle: 'gamma-note', score: 0.9 - i * 0.01 })),
        { handle: 'alpha-note', score: 0.5 },
      ];
      const source = stubSource(chunks);

      const out = await getSemanticCandidates({
        q: 'retrieval', limit: 2, source,
        filterClause: 'm.project_id = ANY($1) AND ',
        filterParams: [[projectId]],
        chunkBatch: 3,
      });

      expect(out.rounds).toBeGreaterThan(1);
      expect(handlesOf(out.candidates.map((c) => c.memoryId))).toEqual(['alpha-note']);
    });
  });

  describe('authority is applied to similarity before ranking', () => {
    it('promotes a canonical memory above a higher-similarity one, flipping order', async () => {
      // Both fixtures are `plan` type (no evergreen modifier), so canonical 2.0
      // vs normal 1.0 is the only difference and the flip is unambiguous:
      //   beta  0.40 * 2.0 canonical = 0.80  (wins)
      //   alpha 0.60 * 1.0 normal    = 0.60
      // Asserting only the modifiers would pass even if the re-sort were
      // removed entirely, which is the contract this test exists to prove.
      await add(projectId, 'plan-lo', 'Plan Low', 'Low similarity plan.', 'plan');
      await add(projectId, 'plan-hi', 'Plan High', 'High similarity plan.', 'plan');

      const md = await client.query<{ id: string }>(
        "SELECT id FROM metadata WHERE entity_type = 'memory' AND field = 'search_priority'",
      );
      expect(md.rows.length, 'search_priority metadata must be registered by migration').toBe(1);
      await client.query(
        `INSERT INTO memory_metadata (memory_id, metadata_id, value) VALUES ($1, $2, 'canonical')
         ON CONFLICT (memory_id, metadata_id) DO UPDATE SET value = 'canonical'`,
        [ids['plan-lo'], md.rows[0].id],
      );

      const source = stubSource([
        { handle: 'plan-hi', score: 0.60 },
        { handle: 'plan-lo', score: 0.40 },
      ]);

      const out = await getSemanticCandidates({
        q: 'retrieval', limit: 10, source, filterClause: '', filterParams: [],
      });

      // Raw similarity order is hi, lo. Authority must invert it.
      expect(handlesOf(out.candidates.map((c) => c.memoryId))).toEqual(['plan-lo', 'plan-hi']);
      const lo = out.candidates[0];
      expect(lo.authority).toBe(2.0);
      expect(lo.rawSimilarity).toBeCloseTo(0.40, 5);
      expect(lo.adjustedScore).toBeCloseTo(0.80, 5);
    });

    it('demotes bookkeeping below a lower-similarity normal memory', async () => {
      const md = await client.query<{ id: string }>(
        "SELECT id FROM metadata WHERE entity_type = 'memory' AND field = 'search_priority'",
      );
      await client.query(
        `INSERT INTO memory_metadata (memory_id, metadata_id, value) VALUES ($1, $2, 'bookkeeping')
         ON CONFLICT (memory_id, metadata_id) DO UPDATE SET value = 'bookkeeping'`,
        [ids['beta-note'], md.rows[0].id],
      );

      const source = stubSource([
        { handle: 'beta-note', score: 0.90 },
        { handle: 'alpha-note', score: 0.40 },
      ]);

      const out = await getSemanticCandidates({
        q: 'retrieval', limit: 10, source, filterClause: '', filterParams: [],
      });

      // 0.90 * 0.25 = 0.225 loses to 0.40 * 1.6 = 0.64 despite far higher
      // similarity. A bookkeeping row is exactly the kind that used to bury
      // documentation.
      expect(handlesOf(out.candidates.map((c) => c.memoryId))).toEqual(['alpha-note', 'beta-note']);
    });

    it('keeps raw similarity separate from the adjusted ranking value', async () => {
      const source = stubSource([{ handle: 'alpha-note', score: 0.5 }]);

      const out = await getSemanticCandidates({
        q: 'retrieval', limit: 10, source, filterClause: '', filterParams: [],
      });

      const c = out.candidates[0];
      expect(c.rawSimilarity).toBeCloseTo(0.5, 5);
      expect(c.adjustedScore).toBeCloseTo(0.8, 5); // 0.5 * 1.6 evergreen
      expect(c.adjustedScore).not.toBeCloseTo(c.rawSimilarity, 5);
    });
  });

  describe('embedding reuse', () => {
    it('uses a supplied embedding and never calls the text path', async () => {
      const source = stubSource([{ handle: 'alpha-note', score: 0.7 }]);

      await getSemanticCandidates({
        q: 'retrieval', embedding: new Array(768).fill(0.01), limit: 10,
        source, filterClause: '', filterParams: [],
      });

      // unified_search embeds once for every backend; a second embed here
      // would double sidecar cost.
      expect(source.embeddingCalls).toBeGreaterThan(0);
      expect(source.textCalls).toBe(0);
    });

    it('falls back to the text path when no embedding is supplied', async () => {
      const source = stubSource([{ handle: 'alpha-note', score: 0.7 }]);

      await getSemanticCandidates({
        q: 'retrieval', limit: 10, source, filterClause: '', filterParams: [],
      });

      expect(source.textCalls).toBeGreaterThan(0);
      expect(source.embeddingCalls).toBe(0);
    });
  });

  describe('exact-identifier preflight', () => {
    it('short-circuits on an exact handle', async () => {
      const pre = await exactIdentifierPreflight({
        q: 'alpha-note', filterClause: '', filterParams: [],
      });
      expect(pre.shortCircuit).toBe(true);
      expect(pre.matchedIds).toEqual([ids['alpha-note']]);
    });

    it('short-circuits on a handle written with different separators', async () => {
      const pre = await exactIdentifierPreflight({
        q: 'Alpha Note', filterClause: '', filterParams: [],
      });
      expect(pre.shortCircuit).toBe(true);
      expect(pre.matchedIds).toEqual([ids['alpha-note']]);
    });

    it('short-circuits on a full UUID', async () => {
      const pre = await exactIdentifierPreflight({
        q: ids['alpha-note'], filterClause: '', filterParams: [],
      });
      expect(pre.shortCircuit).toBe(true);
    });

    it('does NOT short-circuit when filters exclude the matched memory', async () => {
      // This is the filter-aware requirement. Short-circuiting here would skip
      // semantic retrieval and then return nothing at all, because the only
      // exact match is ineligible.
      const pre = await exactIdentifierPreflight({
        q: 'gamma-note',
        filterClause: 'm.project_id = ANY($1) AND ',
        filterParams: [[projectId]],
      });
      expect(pre.shortCircuit).toBe(false);
      expect(pre.matchedIds).toEqual([]);
    });

    it('does NOT short-circuit on a partial handle', async () => {
      const pre = await exactIdentifierPreflight({
        q: 'alpha', filterClause: '', filterParams: [],
      });
      expect(pre.shortCircuit).toBe(false);
    });

    it('does NOT short-circuit on ordinary prose', async () => {
      const pre = await exactIdentifierPreflight({
        q: 'content about retrieval', filterClause: '', filterParams: [],
      });
      expect(pre.shortCircuit).toBe(false);
    });

    it('does not embed when the identifier short-circuits', async () => {
      // The contract is "no semantic memory work on a direct lookup". Proven by
      // driving the real decision: preflight first, adapter only if it declines.
      const source = stubSource([{ handle: 'alpha-note', score: 0.9 }]);
      const embedSpy = vi.spyOn(source, 'query');

      const pre = await exactIdentifierPreflight({
        q: 'alpha-note', filterClause: '', filterParams: [],
      });
      if (!pre.shortCircuit) {
        await getSemanticCandidates({
          q: 'alpha-note', limit: 10, source, filterClause: '', filterParams: [],
        });
      }

      expect(pre.shortCircuit).toBe(true);
      expect(embedSpy).not.toHaveBeenCalled();
    });
  });
});
