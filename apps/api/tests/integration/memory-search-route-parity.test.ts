import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { setupTestDb, TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import memoryRoutes from '../../src/routes/memories';
import projectRoutes from '../../src/routes/projects';
import projectMemoryRoutes from '../../src/routes/project-memories';

/**
 * Route parity for memory keyword search.
 *
 * `GET /api/memories` and `GET /api/projects/:id/memories` carried duplicate
 * ranking SQL, so a change to one could silently diverge from the other. Both
 * now build their match sources from utils/memory-search-sql.ts; these tests
 * hold that contract.
 *
 * Comparison is scope-fair BY CONSTRUCTION: the global request carries
 * `project_id`, so the database applies the same scope to both queries.
 *
 * Filtering the returned page client-side is NOT equivalent and was the first
 * version of this test. With a shared `limit`, other-project hits occupy slots
 * in the global page and can push same-project rows off it entirely, so the
 * comparison silently drops rows the scoped route returned. Only the
 * cross-project isolation test below issues an unscoped request.
 */
describe('Memory search route parity', () => {
  let app: FastifyInstance;
  let client: Client;
  let projectId: string;
  let otherProjectId: string;

  /** Issue the same logical search through either route. The global call is
   *  scoped server-side via project_id so both queries see the same corpus. */
  const search = async (q: string, scoped: boolean, extra = '', limit = 20) => {
    const url = scoped
      ? `/api/projects/${projectId}/memories?q=${encodeURIComponent(q)}&compact=true&limit=${limit}${extra}`
      : `/api/memories?q=${encodeURIComponent(q)}&project_id=${projectId}&compact=true&limit=${limit}${extra}`;
    const res = await app.inject({ method: 'GET', url });
    expect(res.statusCode).toBe(200);
    return JSON.parse(res.payload);
  };

  /** Unscoped global search — only for proving cross-project visibility. */
  const searchUnscoped = async (q: string) => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/memories?q=${encodeURIComponent(q)}&compact=true&limit=20`,
    });
    expect(res.statusCode).toBe(200);
    return JSON.parse(res.payload);
  };

  const handles = (body: any) => (body.memories || []).map((m: any) => m.handle);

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

  beforeEach(async () => {
    await client.query('TRUNCATE projects CASCADE');

    const mk = async (handle: string, name: string) => {
      const res = await app.inject({
        method: 'POST', url: '/api/projects', payload: { handle, name },
      });
      return JSON.parse(res.payload).project.id as string;
    };
    projectId = await mk('parity-main', 'Parity Main');
    otherProjectId = await mk('parity-other', 'Parity Other');

    const add = async (pid: string, handle: string, title: string, content: string, type = 'context') => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/projects/${pid}/memories`,
        payload: { handle, title, content, type, ...(['context', 'pattern', 'commands'].includes(type) ? { parent_type: 'knowledge' } : {}) },
      });
      return JSON.parse(res.payload).memory.id as string;
    };

    // Deterministic corpus. Terms are invented so nothing else in a seeded test
    // database can match them.
    await add(projectId, 'ctx-zorblat-pipeline', 'Zorblat pipeline overview', 'The zorblat pipeline moves widgets through quaffle stages.');
    const runbookId = await add(projectId, 'zorblat-runbook', 'Zorblat runbook', 'Operate the zorblat pipeline. Quaffle restarts are safe.');
    await add(projectId, 'zorblat-appendix', 'Zorblat appendix', 'Further zorblat notes, enough rows to page through.');
    await add(projectId, 'unrelated-topic', 'Unrelated topic', 'Nothing about the pipeline here, only frobnitz.');
    // Same term in a different project: must appear globally, never in scoped.
    await add(otherProjectId, 'other-zorblat-notes', 'Other zorblat notes', 'A zorblat mention living in another project.');
    // Matches in the title only — nothing in the body repeats the term.
    await add(projectId, 'title-only-match', 'Kerfuffle handling', 'Body text deliberately avoids repeating that word.');

    // Tag fixture for tags-mode parity. PATCH addresses a memory by UUID.
    await app.inject({
      method: 'PATCH',
      url: `/api/projects/${projectId}/memories/${runbookId}`,
      payload: { tags: ['plugh'] },
    });
  });

  it('returns the same ordering for the same query through both routes', async () => {
    for (const q of ['zorblat', 'quaffle', 'zorblat pipeline']) {
      const g = handles(await search(q, false));
      const s = handles(await search(q, true));
      expect(s, `scoped result for "${q}"`).toEqual(g);
    }
  });

  it('keeps other projects out of the scoped route but present globally', async () => {
    const globalAll = handles(await searchUnscoped('zorblat'));
    const scoped = handles(await search('zorblat', true));
    expect(globalAll).toContain('other-zorblat-notes');
    expect(scoped).not.toContain('other-zorblat-notes');
  });

  it('agrees on ordering under a type filter', async () => {
    const g = handles(await search('zorblat', false, '&type=context'));
    const s = handles(await search('zorblat', true, '&type=context'));
    expect(s).toEqual(g);
  });

  it('agrees on ordering in content search mode', async () => {
    const g = handles(await search('zorblat', false, '&search_mode=content'));
    const s = handles(await search('zorblat', true, '&search_mode=content'));
    expect(s).toEqual(g);
  });

  it('agrees on ordering in tag search mode', async () => {
    // tags mode ignores title/content entirely, so only the tagged memory matches.
    const g = handles(await search('plugh', false, '&search_mode=tags'));
    const s = handles(await search('plugh', true, '&search_mode=tags'));
    expect(s).toEqual(g);
    expect(s).toEqual(['zorblat-runbook']);
  });

  it('agrees when a query matches nothing', async () => {
    const g = handles(await search('xyzzynomatch', false));
    const s = handles(await search('xyzzynomatch', true));
    expect(g).toEqual([]);
    expect(s).toEqual([]);
  });

  it('agrees on total_count and has_more across a paginated result', async () => {
    // limit=1 forces real pagination rather than a single full page, so the
    // count assertion is not trivially satisfied by returning everything.
    const g = await search('zorblat', false, '', 1);
    const s = await search('zorblat', true, '', 1);
    expect(s.pagination.total_count).toBe(g.pagination.total_count);
    expect(s.pagination.has_more).toBe(g.pagination.has_more);
    expect(s.pagination.total_count).toBe(3);
    expect(s.pagination.has_more).toBe(true);
    expect(s.memories).toHaveLength(1);
  });

  it('agrees page by page when walking offsets', async () => {
    const gAll: string[] = [];
    const sAll: string[] = [];
    for (let offset = 0; offset < 3; offset++) {
      gAll.push(...handles(await search('zorblat', false, `&offset=${offset}`, 1)));
      sAll.push(...handles(await search('zorblat', true, `&offset=${offset}`, 1)));
    }
    expect(sAll).toEqual(gAll);
  });

  it('counts a memory that matches only in its title', async () => {
    // The count query originally omitted the title branch, so a title-only
    // match was returned by the result query but never counted.
    const body = await search('kerfuffle', true);
    expect(handles(body)).toEqual(['title-only-match']);
    expect(body.pagination.total_count).toBe(1);
  });
});
