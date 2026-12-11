import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { setupTestDb, TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import memoryRoutes from '../../src/routes/memories';
import projectRoutes from '../../src/routes/projects';
import projectMemoryRoutes from '../../src/routes/project-memories';

/**
 * Zero-result recount eligibility.
 *
 * When the strict pass returns no rows, a second query recounts matches to
 * decide whether the fallback should run. That recount rebuilt its own filter
 * list and omitted pinned, sync flags, min_length, tag, handle, and name.
 *
 * The consequence is worse than a wrong number. A strict match that the filters
 * exclude still made the count non-zero, which both reported a count with no
 * rows AND suppressed the fallback — so a different, genuinely eligible memory
 * that only the fallback could find was never returned.
 *
 * These tests are shaped to expose suppression, not merely bypass: an
 * ineligible row matches strictly, a different eligible row matches only by
 * fallback prefix, and the eligible row must still come back.
 */
describe('Memory search — zero-result recount honors every filter', () => {
  let app: FastifyInstance;
  let client: Client;
  let projectId: string;

  const search = async (params: string) => {
    const res = await app.inject({ method: 'GET', url: `/api/memories?${params}` });
    expect(res.statusCode).toBe(200);
    return JSON.parse(res.payload);
  };
  const handles = (b: any) => (b.memories || []).map((m: any) => m.handle);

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
    await client.end();
    await app.close();
  });

  let eligibleId: string;

  beforeEach(async () => {
    await client.query('TRUNCATE projects CASCADE');
    const pr = await app.inject({ method: 'POST', url: '/api/projects', payload: { handle: 'recount', name: 'Recount' } });
    projectId = JSON.parse(pr.payload).project.id;

    const add = async (handle: string, title: string, content: string) => {
      const res = await app.inject({
        method: 'POST', url: `/api/projects/${projectId}/memories`,
        payload: { handle, title, content, type: 'context', parent_type: 'knowledge' },
      });
      return JSON.parse(res.payload).memory.id as string;
    };

    // The two rows must be reachable by MECHANICALLY DIFFERENT paths, or the
    // test proves nothing. Verified against Postgres:
    //   websearch_to_tsquery('vorp')  -> 'vorp'
    //   'vorp' matches strict-ineligible   (contains the exact lexeme)
    //   'vorp' does NOT match fallback-eligible (it has 'vorpal', a different lexeme)
    //   to_tsquery('vorp:*') matches BOTH  (prefix expansion)
    //
    // An earlier version queried "vorpal blade" against a row containing both
    // words; websearch ANDs them, so that row matched the strict pass and the
    // test was vacuous.
    await add('strict-ineligible', 'Vorp reference', 'The vorp subsystem, described strictly.');
    eligibleId = await add('fallback-eligible', 'Vorpal helper', 'A vorpal helper note.');
  });

  const makeEligible = async (kind: 'tag' | 'pinned') => {
    if (kind === 'tag') {
      await app.inject({
        method: 'PATCH', url: `/api/projects/${projectId}/memories/${eligibleId}`,
        payload: { tags: ['keepme'] },
      });
    } else {
      const md = await client.query<{ id: string }>(
        "SELECT id FROM metadata WHERE entity_type = 'memory' AND field = 'is-pinned'",
      );
      await client.query(
        `INSERT INTO memory_metadata (memory_id, metadata_id, value) VALUES ($1, $2, 'true')
         ON CONFLICT (memory_id, metadata_id) DO UPDATE SET value = 'true'`,
        [eligibleId, md.rows[0].id],
      );
    }
  };

  /** Precondition: unfiltered, the strict pass finds the exact-lexeme row and
   *  therefore never runs the fallback, so the prefix-only row is absent. If
   *  this does not hold the suppression tests below are meaningless. */
  const assertPreconditions = async () => {
    const baseline = await search('q=vorp&compact=true&limit=20');
    expect(handles(baseline), 'strict pass should return only the exact-lexeme row')
      .toEqual(['strict-ineligible']);
  };

  it('returns the eligible fallback row under a tag filter', async () => {
    await makeEligible('tag');
    await assertPreconditions();
    // With the tag filter, the exact-lexeme row is excluded, so the strict pass
    // is empty. The recount must agree it is empty — counting the excluded row
    // would skip the fallback and lose the tagged row entirely.
    const res = await search('q=vorp&tag=keepme&compact=true&limit=20');
    expect(handles(res)).toEqual(['fallback-eligible']);
    expect(res.pagination.total_count).toBe(1);
  });

  it('returns the eligible fallback row under a pinned filter', async () => {
    await makeEligible('pinned');
    await assertPreconditions();
    const res = await search('q=vorp&pinned=true&compact=true&limit=20');
    expect(handles(res)).toEqual(['fallback-eligible']);
    expect(res.pagination.total_count).toBe(1);
  });

  it('never reports a count without rows when a filter excludes every strict match', async () => {
    // Nothing is tagged, so the tag filter excludes everything. The old recount
    // counted the ineligible strict match and returned total_count = 1 with an
    // empty rows array.
    const res = await search('q=vorp&tag=nosuchtag&compact=true&limit=20');
    expect(handles(res)).toEqual([]);
    expect(res.pagination.total_count).toBe(0);
  });

  it('keeps count and rows consistent under min_length', async () => {
    const res = await search('q=vorp&min_length=100000&compact=true&limit=20');
    expect(handles(res)).toEqual([]);
    expect(res.pagination.total_count).toBe(0);
  });

  it('returns the eligible fallback row under a handle filter', async () => {
    await assertPreconditions();
    // Same suppression shape: the strict match has a different handle and is
    // excluded, so the fallback must run and return the requested one.
    // Asserted by IDENTITY, not by count equality — equality alone is satisfied
    // by 0 === 0 and would pass even if the row were lost.
    const res = await search('q=vorp&handle=fallback-eligible&compact=true&limit=20');
    expect(handles(res)).toEqual(['fallback-eligible']);
    expect(res.pagination.total_count).toBe(1);
  });

  it('applies a handle filter to a query that matches other rows strictly', async () => {
    // Separate from the suppression case: this is the outer-filter bypass.
    // handle/name were appended as raw SQL whose join keyword was chosen by
    // testing the query for /\n\s*WHERE\s/. That regex matched the WHERE inside
    // the ranking CTE, so the condition was appended to an outer SELECT with no
    // WHERE of its own and the filter vanished — a handle filter combined with
    // q returned the whole unfiltered result set.
    const unfiltered = await search('q=vorp&compact=true&limit=20');
    expect(handles(unfiltered)).toEqual(['strict-ineligible']);

    const filtered = await search('q=vorp&handle=strict-ineligible&compact=true&limit=20');
    expect(handles(filtered)).toEqual(['strict-ineligible']);

    // Requesting a handle that does not match the strict row must not fall back
    // to returning it anyway. Asserted as exact equality rather than every():
    // an empty array satisfies every() vacuously.
    const other = await search('q=vorp&handle=fallback-eligible&compact=true&limit=20');
    expect(handles(other)).toEqual(['fallback-eligible']);
  });

  it('applies a name filter to a query that matches other rows strictly', async () => {
    const res = await search('q=vorp&name=Nonexistent%20Title&compact=true&limit=20');
    expect(handles(res)).toEqual([]);
    expect(res.pagination.total_count).toBe(0);
  });

  it('leaves unfiltered fallback behavior unchanged', async () => {
    // A query no row matches strictly, so the fallback runs for both rows.
    const res = await search('q=vor&compact=true&limit=20');
    expect(handles(res).sort()).toEqual(['fallback-eligible', 'strict-ineligible']);
    expect(res.pagination.total_count).toBe(2);
  });
});
