import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { setupTestDb, TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import projectRoutes from '../../src/routes/projects';
import projectMemoryRoutes from '../../src/routes/project-memories';

/**
 * Filter contract for keyword search on GET /api/projects/:id/memories.
 *
 * Two defects, both the same class the cross-project route had repaired in
 * commit 928d1465 and both missed here because the two routes build their outer
 * clauses and their recount predicates separately:
 *
 *  - `handle` / `name` combined with `q` were dropped entirely, returning the
 *    whole unfiltered result set. The join keyword was chosen by testing the
 *    query text for /\n\s*WHERE\s/, which matches the WHERE inside the ranking
 *    CTE, so the condition was appended to an outer SELECT that had none.
 *
 *  - The zero-result recount rebuilt its own predicate from project, type, and
 *    status only. A strict match the filters excluded still made the count
 *    non-zero, which both reported a count with no rows AND suppressed a
 *    fallback that would have found an eligible memory.
 *
 * Neither involves retrieval mode; both are plain keyword-search behavior.
 */
describe('GET /api/projects/:id/memories — keyword filter contract', () => {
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
      method: 'POST', url: `/api/projects/${projectId}/memories`,
        payload: { handle, title, content, type,
          ...(['context', 'pattern', 'commands'].includes(type) ? { parent_type: 'knowledge' } : {}),
        },
    });
    expect(res.statusCode).toBe(201);
    ids[handle] = JSON.parse(res.payload).memory.id;
    return ids[handle];
  };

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

    const r = await app.inject({
      method: 'POST', url: '/api/projects', payload: { handle: 'pk', name: 'ProjKeyword' },
    });
    projectId = JSON.parse(r.payload).project.id;

    await add('widget-guide', 'Widget guide', 'How to configure the widget subsystem.');
  });

  describe('keyword-mode filter contract (pre-existing defect)', () => {
    /**
     * `handle`/`name` combined with `q` were dropped entirely on this route,
     * returning the whole unfiltered result set. Same defect and same cause as
     * the cross-project route's, repaired in 928d1465: the join keyword was
     * chosen by testing the query text for /\n\s*WHERE\s/, which matches the
     * WHERE inside the ranking CTE, so the condition was appended to an outer
     * SELECT that had none and silently vanished.
     *
     * This is keyword-mode behavior, independent of retrieval mode — found
     * while adding the semantic filter tests below.
     */
    beforeEach(async () => {
      await add('alpha-one', 'Alpha One', 'alpha shared content here');
      await add('alpha-two', 'Alpha Two', 'alpha shared content here');
      await add('alpha-three', 'Alpha Three', 'alpha shared content here');
    });

    it('honors handle together with q', async () => {
      const { body } = await search('q=alpha&handle=alpha-one&compact=true');
      expect(handlesOf(body)).toEqual(['alpha-one']);
      expect(body.pagination.total_count).toBe(1);
    });

    it('honors name together with q', async () => {
      const { body } = await search('q=alpha&name=Alpha%20Two&compact=true');
      expect(handlesOf(body)).toEqual(['alpha-two']);
    });

    it('returns nothing for a handle that does not match the query', async () => {
      const { body } = await search('q=alpha&handle=widget-guide&compact=true');
      expect(handlesOf(body)).toEqual([]);
    });

    it('still returns everything when no handle filter is given', async () => {
      const { body } = await search('q=alpha&compact=true');
      expect(handlesOf(body).length).toBe(3);
    });
  });

  describe('zero-result recount honors every filter', () => {
    /**
     * When the strict pass returns nothing, a recount decides whether the
     * fallback runs. This route rebuilt its own predicate from project, type,
     * and status only — omitting pinned, sync flags, min_length, tag, handle,
     * and name, and resolving `type` without knowledge-family expansion.
     *
     * The consequence is worse than a wrong number: a strict match the filters
     * exclude still made the count non-zero, which both reported a count with
     * no rows AND suppressed a fallback that would have found an eligible
     * memory. Same defect repaired globally in 928d1465.
     *
     * These are shaped to expose SUPPRESSION, not merely a bypass: an
     * ineligible row matches strictly, a different eligible row matches only by
     * fallback prefix expansion, and the eligible row must still come back.
     */
    let eligibleId: string;

    beforeEach(async () => {
      // Mechanically distinct paths, verified against Postgres:
      //   websearch_to_tsquery('vorp') -> 'vorp'
      //   matches strict-ineligible (exact lexeme), NOT fallback-eligible
      //   ('vorpal' is a different lexeme); 'vorp:*' prefix-matches both.
      await add('strict-ineligible', 'Vorp reference', 'The vorp subsystem, described strictly.');
      eligibleId = await add('fallback-eligible', 'Vorpal helper', 'A vorpal helper note.');
    });

    /** Unfiltered, the strict pass finds the exact-lexeme row and never runs
     *  the fallback — so the prefix-only row is absent. If this does not hold,
     *  the suppression assertions below prove nothing. */
    const assertPreconditions = async () => {
      const baseline = await search('q=vorp&compact=true&limit=20');
      expect(handlesOf(baseline.body), 'strict pass should return only the exact-lexeme row')
        .toEqual(['strict-ineligible']);
    };

    it('returns the eligible fallback row under a pinned filter', async () => {
      const md = await client.query<{ id: string }>(
        "SELECT id FROM metadata WHERE entity_type = 'memory' AND field = 'is-pinned'",
      );
      await client.query(
        `INSERT INTO memory_metadata (memory_id, metadata_id, value) VALUES ($1, $2, 'true')
         ON CONFLICT (memory_id, metadata_id) DO UPDATE SET value = 'true'`,
        [eligibleId, md.rows[0].id],
      );
      await assertPreconditions();

      // The pinned filter excludes the exact-lexeme row, so the strict pass is
      // empty. The recount must agree it is empty — counting the excluded row
      // skips the fallback and loses the pinned row entirely.
      const { body } = await search('q=vorp&pinned=true&compact=true&limit=20');
      expect(handlesOf(body)).toEqual(['fallback-eligible']);
      expect(body.pagination.total_count).toBe(1);
    });

    it('returns the eligible fallback row under a tag filter', async () => {
      await app.inject({
        method: 'PATCH', url: `/api/projects/${projectId}/memories/${eligibleId}`,
        payload: { tags: ['keepme'] },
      });
      await assertPreconditions();

      const { body } = await search('q=vorp&tag=keepme&compact=true&limit=20');
      expect(handlesOf(body)).toEqual(['fallback-eligible']);
      expect(body.pagination.total_count).toBe(1);
    });

    it('returns the eligible fallback row under a handle filter', async () => {
      await assertPreconditions();

      const { body } = await search('q=vorp&handle=fallback-eligible&compact=true&limit=20');
      expect(handlesOf(body)).toEqual(['fallback-eligible']);
      expect(body.pagination.total_count).toBe(1);
    });

    it('returns the eligible fallback row under a min_length filter', async () => {
      // A long eligible row, with the strict row left short.
      await add('vorpal-long', 'Vorpal long', 'vorpal '.repeat(200));
      await assertPreconditions();

      const { body } = await search('q=vorp&min_length=500&compact=true&limit=20');
      expect(handlesOf(body)).toContain('vorpal-long');
      expect(handlesOf(body)).not.toContain('strict-ineligible');
    });

    it('leaves unfiltered behavior unchanged', async () => {
      const { body } = await search('q=vorp&compact=true&limit=20');
      expect(handlesOf(body)).toEqual(['strict-ineligible']);
      expect(body.pagination.total_count).toBe(1);
    });
  });
});
