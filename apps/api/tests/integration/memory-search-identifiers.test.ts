import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { setupTestDb, TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import memoryRoutes from '../../src/routes/memories';
import projectRoutes from '../../src/routes/projects';
import projectMemoryRoutes from '../../src/routes/project-memories';

/**
 * Deterministic identifier retrieval.
 *
 * Searching a memory by its own handle used to return nothing: handle was not a
 * match source, and websearch_to_tsquery reads a hyphenated string as a phrase
 * requiring adjacency. Exact identifier matches are now a retrieval contract —
 * they sort ahead of text relevance — while prefix/contains overlap only
 * contributes a bounded bonus, so a topic query that collides with a handle
 * namespace is not converted into an identifier lookup.
 *
 * Every fixture uses invented terms so a seeded test database cannot interfere.
 */
describe('Memory search — identifier retrieval', () => {
  let app: FastifyInstance;
  let client: Client;
  let projectId: string;
  let otherProjectId: string;
  let grumbolId: string;

  const search = async (q: string, scoped: boolean, extra = '', limit = 20) => {
    const url = scoped
      ? `/api/projects/${projectId}/memories?q=${encodeURIComponent(q)}&compact=true&limit=${limit}${extra}`
      : `/api/memories?q=${encodeURIComponent(q)}&project_id=${projectId}&compact=true&limit=${limit}${extra}`;
    const res = await app.inject({ method: 'GET', url });
    expect(res.statusCode).toBe(200);
    return JSON.parse(res.payload);
  };
  const handles = (body: any) => (body.memories || []).map((m: any) => m.handle);
  /** Assert the same expectation holds through both routes. */
  const bothRoutes = async (q: string, check: (hs: string[], body: any) => void, extra = '') => {
    for (const scoped of [false, true]) {
      const body = await search(q, scoped, extra);
      check(handles(body), body);
    }
  };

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
    const mkProject = async (handle: string, name: string) => {
      const res = await app.inject({ method: 'POST', url: '/api/projects', payload: { handle, name } });
      return JSON.parse(res.payload).project.id as string;
    };
    projectId = await mkProject('ident-main', 'Ident Main');
    otherProjectId = await mkProject('ident-other', 'Ident Other');

    const add = async (pid: string, handle: string, title: string, content: string, type = 'context') => {
      const res = await app.inject({
        method: 'POST', url: `/api/projects/${pid}/memories`, payload: { handle, title, content, type, ...(['context', 'pattern', 'commands'].includes(type) ? { parent_type: 'knowledge' } : {}) },
      });
      return JSON.parse(res.payload).memory.id as string;
    };

    grumbolId = await add(projectId, 'grumbol-widget', 'Grumbol widget reference', 'A short note about the grumbol widget.');
    // Collision: mentions "grumbol widget" far more often, so it wins on text
    // relevance. The exact handle above must still come first.
    await add(projectId, 'unrelated-essay', 'Grumbol widget grumbol widget deep dive',
      'grumbol widget grumbol widget grumbol widget grumbol widget grumbol widget everywhere.');
    // Namespace siblings: prefix matches that must NOT bury a stronger text match.
    await add(projectId, 'grumbol-widget-notes-a', 'Sibling A', 'Filler.');
    await add(projectId, 'grumbol-widget-notes-b', 'Sibling B', 'Filler.');
    await add(projectId, 'ctx-grumbol-widget', 'Prefixed variant', 'Contains-tier overlap only.');
    await add(otherProjectId, 'grumbol-widget', 'Same handle, other project', 'Should never appear in scoped results.');

    // Boundary fixtures. `grum` is an interior lexical substring of
    // `grumbol-widget` but never a whole token, so it must not enter through
    // identifier matching. `zt` is below the 3-char floor.
    await add(projectId, 'prefix-grumbol-suffix', 'Interior token holder', 'Filler text with no shared words.');
    await add(projectId, 'zt-short-token', 'Short token holder', 'Filler text with no shared words.');
  });

  it('returns the exact handle first through both routes', async () => {
    await bothRoutes('grumbol-widget', (hs) => expect(hs[0]).toBe('grumbol-widget'));
  });

  it('returns the memory for an exact UUID', async () => {
    await bothRoutes(grumbolId, (hs) => expect(hs[0]).toBe('grumbol-widget'));
  });

  it('puts the exact handle above a stronger text match', async () => {
    // As a topic query both rows match on text; unrelated-essay repeats the
    // words far more often and wins on ts_rank_cd alone. Exactness is a
    // contract, not a score, so the handle owner still leads.
    await bothRoutes('grumbol widget', (hs) => {
      expect(hs).toContain('unrelated-essay');
      expect(hs[0]).toBe('grumbol-widget');
      expect(hs.indexOf('grumbol-widget')).toBeLessThan(hs.indexOf('unrelated-essay'));
    });
  });

  it('normalizes hyphen, underscore, space, and case variants identically', async () => {
    for (const variant of ['grumbol-widget', 'grumbol_widget', 'GRUMBOL-WIDGET', 'Grumbol-Widget']) {
      await bothRoutes(variant, (hs) => expect(hs[0], `variant "${variant}"`).toBe('grumbol-widget'));
    }
  });

  it('does not let prefix siblings bury a stronger text match', async () => {
    // "grumbol widget" as a topic query: the exact handle leads, but the two
    // prefix siblings (empty filler bodies) must not outrank the essay that is
    // genuinely about the topic. This is the session-summary namespace case.
    await bothRoutes('grumbol widget', (hs) => {
      expect(hs[0]).toBe('grumbol-widget');
      expect(hs.indexOf('unrelated-essay')).toBeLessThan(hs.indexOf('grumbol-widget-notes-a'));
      expect(hs.indexOf('unrelated-essay')).toBeLessThan(hs.indexOf('grumbol-widget-notes-b'));
    });
  });

  it('includes contains-tier matches in the result set', async () => {
    await bothRoutes('grumbol-widget', (hs) => expect(hs).toContain('ctx-grumbol-widget'));
  });

  it('does not leak identifier_tier into the full response shape', async () => {
    const res = await app.inject({
      method: 'GET', url: `/api/memories?q=grumbol-widget&project_id=${projectId}&limit=2`,
    });
    const body = JSON.parse(res.payload);
    expect(body.memories.length).toBeGreaterThan(0);
    for (const m of body.memories) expect(m).not.toHaveProperty('identifier_tier');
  });

  it('does not leak identifier_tier into the compact response shape', async () => {
    const body = await search('grumbol-widget', true);
    expect(body.memories.length).toBeGreaterThan(0);
    for (const m of body.memories) expect(m).not.toHaveProperty('identifier_tier');
  });

  it('keeps identifier matching out of tags-only mode', async () => {
    // Two tagged rows, deliberately tagged in the opposite order to their
    // handle-match strength. tags mode must ignore handles entirely.
    await app.inject({
      method: 'PATCH', url: `/api/projects/${projectId}/memories/${grumbolId}`, payload: { tags: ['zonk'] },
    });
    const essayRow = await client.query<{ id: string }>(
      'SELECT id FROM memories WHERE handle = $1 AND project_id = $2', ['unrelated-essay', projectId],
    );
    const essayId = essayRow.rows[0].id;
    await app.inject({
      method: 'PATCH', url: `/api/projects/${projectId}/memories/${essayId}`, payload: { tags: ['zonk'] },
    });

    // A tags query naming a handle must not surface that handle via identifier
    // matching — only tag names are searched.
    const byHandle = await search('grumbol-widget', true, '&search_mode=tags');
    expect(handles(byHandle)).toEqual([]);

    // And a real tag query returns both tagged rows.
    const byTag = await search('zonk', true, '&search_mode=tags');
    expect(handles(byTag).sort()).toEqual(['grumbol-widget', 'unrelated-essay']);
  });

  it('does not match an interior substring that is not a token boundary', async () => {
    // `grum` appears inside `grumbol-widget` but is not a whole token. Raw
    // substring matching pulled in 35 handles for a 3-letter fragment on the
    // live corpus; boundary matching pulled in 1.
    //
    // The sibling handles must not be dragged in by a fragment that is not a
    // whole token. (grumbol-widget itself can still arrive via the zero-result
    // prefix fallback, which predates identifier matching and is intended, so
    // it is excluded from this assertion.)
    await bothRoutes('grum', (hs) => {
      expect(hs).not.toContain('grumbol-widget-notes-a');
      expect(hs).not.toContain('prefix-grumbol-suffix');
      expect(hs).not.toContain('ctx-grumbol-widget');
    });
  });

  it('ignores a partial identifier shorter than the minimum length', async () => {
    // Two characters is noise, matching the fallback tokenizer's own floor.
    await bothRoutes('zt', (hs) => expect(hs).not.toContain('zt-short-token'));
  });

  it('still matches a boundary token at the start, end, and interior', async () => {
    // start: grumbol-widget-notes-a begins with `grumbol-`
    await bothRoutes('grumbol', (hs) => {
      expect(hs).toContain('grumbol-widget-notes-a');
    });
    // interior: prefix-grumbol-suffix contains `-grumbol-`
    await bothRoutes('grumbol', (hs) => {
      expect(hs).toContain('prefix-grumbol-suffix');
    });
    // end: ctx-grumbol-widget ends with `-grumbol-widget`
    await bothRoutes('grumbol-widget', (hs) => {
      expect(hs).toContain('ctx-grumbol-widget');
    });
  });

  it('honors an exact match even below the partial-length floor', async () => {
    // The floor applies to partial overlap only — a memory genuinely named `zt`
    // must still be reachable by its exact name.
    await app.inject({
      method: 'POST', url: `/api/projects/${projectId}/memories`,
      payload: { handle: 'zt', title: 'Two letter handle', content: 'Body.', type: 'context', parent_type: 'knowledge' },
    });
    await bothRoutes('zt', (hs) => expect(hs[0]).toBe('zt'));
  });

  it('does not let identifier matching bypass a type filter', async () => {
    await bothRoutes('grumbol-widget', (hs) => expect(hs).toEqual([]), '&type=decision');
  });

  it('does not let identifier matching bypass project scoping', async () => {
    const scoped = handles(await search('grumbol-widget', true));
    // The other project has a memory with the identical handle.
    expect(scoped.filter((h: string) => h === 'grumbol-widget')).toHaveLength(1);
  });

  it('counts identifier matches in total_count', async () => {
    for (const scoped of [false, true]) {
      const body = await search('grumbol-widget', scoped);
      expect(body.pagination.total_count).toBe(body.memories.length);
    }
  });

  it('agrees on total_count and has_more when paginating identifier matches', async () => {
    const g = await search('grumbol-widget', false, '', 1);
    const s = await search('grumbol-widget', true, '', 1);
    expect(s.pagination.total_count).toBe(g.pagination.total_count);
    expect(s.pagination.has_more).toBe(g.pagination.has_more);
    expect(s.memories).toHaveLength(1);
    expect(handles(s)[0]).toBe('grumbol-widget');
  });
});
