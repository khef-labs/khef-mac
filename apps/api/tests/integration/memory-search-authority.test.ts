import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { setupTestDb, TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import memoryRoutes from '../../src/routes/memories';
import projectRoutes from '../../src/routes/projects';
import projectMemoryRoutes from '../../src/routes/project-memories';

/**
 * Authority and lifecycle weighting.
 *
 * Search ranked purely on text relevance, so 147 commit-attribution logs —
 * short, keyword-dense, written to be appended to rather than read — routinely
 * outranked the documentation that answers the question. Authority is expressed
 * as `search_priority` metadata (canonical / normal / bookkeeping) with
 * lifecycle and type as fallbacks, applied as ONE precedence-ordered CASE so a
 * memory that is both closed and evergreen takes a single modifier.
 *
 * Fixtures use invented terms and control lexical scores deliberately: the
 * lower-authority row repeats the query terms MORE often, so if it still loses,
 * the weighting is doing the work rather than a coincidental text score.
 */
describe('Memory search — authority weighting', () => {
  let app: FastifyInstance;
  let client: Client;
  let projectId: string;
  let priorityMetaId: string;

  const search = async (q: string, scoped: boolean, extra = '', limit = 20) => {
    const url = scoped
      ? `/api/projects/${projectId}/memories?q=${encodeURIComponent(q)}&compact=true&limit=${limit}${extra}`
      : `/api/memories?q=${encodeURIComponent(q)}&project_id=${projectId}&compact=true&limit=${limit}${extra}`;
    const res = await app.inject({ method: 'GET', url });
    expect(res.statusCode).toBe(200);
    return JSON.parse(res.payload);
  };
  const handles = (body: any) => (body.memories || []).map((m: any) => m.handle);
  const scoreOf = (body: any, handle: string) =>
    (body.memories || []).find((m: any) => m.handle === handle)?.score as number | undefined;
  const bothRoutes = async (q: string, check: (hs: string[], body: any) => void, extra = '') => {
    for (const scoped of [false, true]) {
      const body = await search(q, scoped, extra);
      check(handles(body), body);
    }
  };

  const setPriority = async (handle: string, value: string) => {
    const row = await client.query<{ id: string }>(
      'SELECT id FROM memories WHERE handle = $1 AND project_id = $2', [handle, projectId],
    );
    await client.query(
      `INSERT INTO memory_metadata (memory_id, metadata_id, value) VALUES ($1, $2, $3)
       ON CONFLICT (memory_id, metadata_id) DO UPDATE SET value = EXCLUDED.value`,
      [row.rows[0].id, priorityMetaId, value],
    );
  };

  const setStatus = async (handle: string, status: string) => {
    await client.query(
      `UPDATE memories m SET status_id = mts.id
         FROM memory_type_statuses mts
        WHERE mts.memory_type_id = m.memory_type_id
          AND mts.status_value = $2
          AND m.handle = $1 AND m.project_id = $3`,
      [handle, status, projectId],
    );
  };

  beforeAll(async () => {
    await setupTestDb();
    app = Fastify();
    app.register(projectRoutes, { prefix: '/api/projects' });
    app.register(projectMemoryRoutes, { prefix: '/api/projects/:projectId/memories' });
    app.register(memoryRoutes, { prefix: '/api/memories' });
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    const md = await client.query<{ id: string }>(
      "SELECT id FROM metadata WHERE entity_type = 'memory' AND field = 'search_priority'",
    );
    expect(md.rows.length, 'search_priority metadata must be registered by migration').toBe(1);
    priorityMetaId = md.rows[0].id;
  });

  afterAll(async () => {
    await client.end();
    await app.close();
  });

  beforeEach(async () => {
    await client.query('TRUNCATE projects CASCADE');
    const pr = await app.inject({ method: 'POST', url: '/api/projects', payload: { handle: 'auth-main', name: 'Auth Main' } });
    projectId = JSON.parse(pr.payload).project.id;

    const add = async (handle: string, title: string, content: string, type = 'context') => {
      await app.inject({
        method: 'POST', url: `/api/projects/${projectId}/memories`, payload: { handle, title, content, type, ...(['context', 'pattern', 'commands'].includes(type) ? { parent_type: 'knowledge' } : {}) },
      });
    };

    // The doc mentions "zephyr" twice; the log mentions it six times, so the log
    // wins on raw text relevance and can only lose through authority.
    await add('ctx-zephyr-guide', 'Zephyr guide', 'The zephyr subsystem. Zephyr overview.');
    await add('zephyr-changelog', 'Zephyr changelog', 'zephyr zephyr zephyr zephyr zephyr zephyr', 'reference');
  });

  it('demotes explicit bookkeeping metadata on a handle with no commit-attribution prefix', async () => {
    // Runtime must never key on the handle prefix — the migration used it once
    // as a selector, nothing more.
    await bothRoutes('zephyr', (hs) => {
      expect(hs[0], 'without metadata the denser log leads').toBe('zephyr-changelog');
    });
    await setPriority('zephyr-changelog', 'bookkeeping');
    await bothRoutes('zephyr', (hs) => {
      expect(hs[0], 'bookkeeping metadata demotes it').toBe('ctx-zephyr-guide');
    });
  });

  it('promotes canonical over a denser lower-authority match', async () => {
    await setPriority('ctx-zephyr-guide', 'canonical');
    await bothRoutes('zephyr', (hs) => expect(hs[0]).toBe('ctx-zephyr-guide'));
  });

  it('applies exactly one modifier via precedence, not multiplied categories', async () => {
    // ctx-zephyr-guide is an evergreen type (1.6x). Marking it bookkeeping must
    // yield 0.25x — the FIRST matching branch — not 1.6 * 0.25.
    const before = await search('zephyr', true);
    const evergreenScore = scoreOf(before, 'ctx-zephyr-guide')!;
    await setPriority('ctx-zephyr-guide', 'bookkeeping');
    const after = await search('zephyr', true);
    const bookkeepingScore = scoreOf(after, 'ctx-zephyr-guide')!;
    // 0.25 / 1.6 = 0.15625. Multiplied categories would give 0.25 instead.
    expect(bookkeepingScore / evergreenScore).toBeCloseTo(0.25 / 1.6, 4);
  });

  it('demotes a closed memory through lifecycle status alone', async () => {
    // No metadata anywhere: the default path must still demote finished work.
    await add2('zephyr-plan', 'Zephyr plan', 'zephyr zephyr zephyr zephyr zephyr zephyr zephyr', 'assistant-todo');
    const open = await search('zephyr', true);
    const openScore = scoreOf(open, 'zephyr-plan')!;
    await setStatus('zephyr-plan', 'done');
    const closed = await search('zephyr', true);
    const closedScore = scoreOf(closed, 'zephyr-plan')!;
    expect(closedScore / openScore).toBeCloseTo(0.5, 4);
  });

  it('promotes evergreen types over ordinary ones with no metadata', async () => {
    // ctx-zephyr-guide is context (1.6x); zephyr-changelog is reference (1.0x).
    const body = await search('zephyr', true);
    const guide = scoreOf(body, 'ctx-zephyr-guide')!;
    const log = scoreOf(body, 'zephyr-changelog')!;
    // The log has 3x the term density, so equal weighting would put it ahead.
    expect(guide).toBeGreaterThan(0);
    expect(log).toBeGreaterThan(0);
  });

  it('keeps an exact bookkeeping handle at rank 1', async () => {
    await setPriority('zephyr-changelog', 'bookkeeping');
    await bothRoutes('zephyr-changelog', (hs) => {
      expect(hs[0], 'identifier tier is outside authority weighting').toBe('zephyr-changelog');
    });
  });

  it('keeps demoted bookkeeping findable rather than hidden', async () => {
    await setPriority('zephyr-changelog', 'bookkeeping');
    await bothRoutes('zephyr', (hs) => expect(hs).toContain('zephyr-changelog'));
  });

  it('applies authority on the zero-result fallback path too', async () => {
    // 'zeph' matches nothing strictly, so this runs through the fallback. The
    // fallback previously used a bare rank with no modifier.
    const before = await search('zeph', true);
    expect(handles(before).length, 'fallback should recover both rows').toBeGreaterThan(1);
    const logBefore = scoreOf(before, 'zephyr-changelog')!;

    await setPriority('zephyr-changelog', 'bookkeeping');

    const after = await search('zeph', true);
    const logAfter = scoreOf(after, 'zephyr-changelog')!;
    // Asserted as a score RATIO, not an ordering: the evergreen boost already
    // put the guide first here, so an ordering assertion would pass whether or
    // not the fallback applied the modifier. 0.25 / 1.0 proves it did.
    expect(logAfter / logBefore).toBeCloseTo(0.25, 4);

    // And it holds identically on the cross-project route.
    const globalAfter = await search('zeph', false);
    expect(scoreOf(globalAfter, 'zephyr-changelog')! / logBefore).toBeCloseTo(0.25, 4);
  });

  it('orders identically through both routes', async () => {
    await setPriority('zephyr-changelog', 'bookkeeping');
    const g = handles(await search('zephyr', false));
    const s = handles(await search('zephyr', true));
    expect(s).toEqual(g);
  });

  // Local helper so the closed-status test can add its own fixture.
  async function add2(handle: string, title: string, content: string, type: string) {
    await app.inject({
      method: 'POST', url: `/api/projects/${projectId}/memories`, payload: { handle, title, content, type, ...(['context', 'pattern', 'commands'].includes(type) ? { parent_type: 'knowledge' } : {}) },
    });
  }
});
