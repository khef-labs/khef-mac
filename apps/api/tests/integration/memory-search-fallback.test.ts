import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { setupTestDb, TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import memoryRoutes from '../../src/routes/memories';
import projectRoutes from '../../src/routes/projects';
import projectMemoryRoutes from '../../src/routes/project-memories';
import { fallbackTokens, shouldExpandSparseStrictQuery } from '../../src/utils/memory-search-sql';
import { normalizeWebsearchQuery } from '../../src/utils/search-query';

/**
 * Zero-result fallback: retry a query that matched nothing using per-token
 * prefix matching.
 *
 * Two defects are covered here. The tokenizer split on whitespace and then
 * stripped punctuation, collapsing `dbx-database-explorer` into the single
 * nonexistent token `dbxdatabaseexplorer` — so the rescue path could not rescue
 * a hyphenated handle, the most common zero-result case. And the fallback
 * existed only on the cross-project route, so the same query could return
 * results globally and nothing when scoped to its own project.
 */
describe('Memory search — zero-result fallback', () => {
  let app: FastifyInstance;
  let client: Client;
  let projectId: string;

  const search = async (q: string, scoped: boolean, extra = '', limit = 20) => {
    const url = scoped
      ? `/api/projects/${projectId}/memories?q=${encodeURIComponent(q)}&compact=true&limit=${limit}${extra}`
      : `/api/memories?q=${encodeURIComponent(q)}&project_id=${projectId}&compact=true&limit=${limit}${extra}`;
    const res = await app.inject({ method: 'GET', url });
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
    const pr = await app.inject({ method: 'POST', url: '/api/projects', payload: { handle: 'fb-main', name: 'FB Main' } });
    projectId = JSON.parse(pr.payload).project.id;

    const add = async (handle: string, title: string, content: string, type = 'context') => {
      const res = await app.inject({
        method: 'POST', url: `/api/projects/${projectId}/memories`, payload: { handle, title, content, type, ...(['context', 'pattern', 'commands'].includes(type) ? { parent_type: 'knowledge' } : {}) },
      });
      return JSON.parse(res.payload).memory.id as string;
    };
    await add('flumox-pipeline-runner', 'Flumox pipeline runner', 'Describes the flumox pipeline runner in detail.');
    await add('quibnar-notes', 'Quibnar notes', 'Assorted quibnar material.', 'assistant-note');
  });

  describe('tokenizer', () => {
    it('splits a hyphenated query into separate tokens', () => {
      expect(fallbackTokens('dbx-database-explorer')).toEqual(['dbx', 'database', 'explorer']);
    });

    it('drops tokens below the minimum length', () => {
      // `db` is two characters; a two-char prefix match is noise, not recall.
      expect(fallbackTokens('ctx-db-schema')).toEqual(['ctx', 'schema']);
    });

    it('leaves plain multi-word queries unchanged', () => {
      expect(fallbackTokens('session summary')).toEqual(['session', 'summary']);
    });

    it('caps the token count', () => {
      expect(fallbackTokens('alpha bravo charlie delta echo foxtrot')).toHaveLength(5);
    });

    it('returns nothing when every token is too short', () => {
      expect(fallbackTokens('a-b')).toEqual([]);
    });
  });

  describe('a sole strict match does not suppress free-text recall', () => {
    const q = 'claude binary missing packaged app';

    const add = async (project: string, handle: string, title: string, content: string, type = 'context') => {
      const res = await app.inject({
        method: 'POST', url: `/api/projects/${project}/memories`,
        payload: { handle, title, content, type, ...(['context', 'pattern', 'commands'].includes(type) ? { parent_type: 'knowledge' } : {}) },
      });
      expect(res.statusCode).toBe(201);
      return JSON.parse(res.payload).memory.id as string;
    };

    it('expands one strict match, retains it, and pages the combined count on both routes', async () => {
      await add(projectId, 'sparse-query-log', 'Query log',
        'claude binary missing packaged app', 'assistant-note');
      await add(projectId, 'desktop-cli-path', 'Claude packaged desktop path',
        'Electron cannot locate the terminal command.');

      const strict = await client.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM memories
         WHERE project_id = $1 AND content_tsv @@ websearch_to_tsquery('english', $2)`,
        [projectId, q],
      );
      expect(strict.rows[0].count).toBe('1');

      for (const scoped of [false, true]) {
        const first = await search(q, scoped, '', 1);
        const second = await search(q, scoped, '&offset=1', 1);
        const beyond = await search(q, scoped, '&offset=2', 1);
        expect(first.pagination.total_count).toBe(2);
        expect(second.pagination.total_count).toBe(2);
        expect(beyond.pagination.total_count).toBe(2);
        expect(handles(beyond)).toEqual([]);
        expect(handles(first)).toEqual(['sparse-query-log']);
        const combined = [...handles(first), ...handles(second)];
        expect(combined).toContain('sparse-query-log');
        expect(combined).toContain('desktop-cli-path');
        expect(new Set(combined).size).toBe(2);
      }
    });

    it('does not let a strict match in another project suppress unscoped results', async () => {
      const pr = await app.inject({
        method: 'POST', url: '/api/projects',
        payload: { handle: 'fb-eval', name: 'FB Eval' },
      });
      const evalId = JSON.parse(pr.payload).project.id as string;
      await add(evalId, 'sparse-query-log', 'Query log',
        'claude binary missing packaged app', 'assistant-note');
      await add(projectId, 'desktop-cli-path', 'Claude packaged desktop path',
        'Electron cannot locate the terminal command.');

      const res = await app.inject({
        method: 'GET',
        url: `/api/memories?q=${encodeURIComponent(q)}&compact=true&limit=20`,
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.payload);
      expect(body.pagination.total_count).toBe(2);
      expect(handles(body).slice(0, 2)).toEqual(['sparse-query-log', 'desktop-cli-path']);
      expect(handles(body)).toContain('sparse-query-log');
    });

    it('also expands the reproduced NOT-query shape under its real parser semantics', async () => {
      const notQuery = 'claude binary not found packaged app';
      await add(projectId, 'sparse-query-log', 'Query log',
        'claude binary missing packaged app', 'assistant-note');
      await add(projectId, 'desktop-cli-path', 'Claude packaged desktop path',
        'Electron cannot locate the terminal command.');
      const normalized = normalizeWebsearchQuery(notQuery);
      expect(normalized).toBe('claude binary -found packaged app');
      const strict = await client.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM memories
         WHERE project_id = $1 AND content_tsv @@ websearch_to_tsquery('english', $2)`,
        [projectId, normalized],
      );
      expect(strict.rows[0].count).toBe('1');
      for (const scoped of [false, true]) {
        const body = await search(notQuery, scoped);
        expect(body.pagination.total_count).toBe(2);
        expect(handles(body)).toContain('desktop-cli-path');
        expect(handles(body)).toContain('sparse-query-log');
      }
    });

    it('keeps a genuinely relevant sole strict content match at rank one', async () => {
      const query = 'resume picker offers dead transcripts';
      await add(projectId, 'resume-picker-liveness',
        'Session liveness decision', 'resume picker offers dead transcripts', 'decision');
      await add(projectId, 'resume-picker-guide',
        'Resume picker offers transcripts', 'How to select a transcript from the picker.');
      for (const scoped of [false, true]) {
        const body = await search(query, scoped);
        expect(body.pagination.total_count).toBe(2);
        expect(handles(body)[0]).toBe('resume-picker-liveness');
      }
    });

    it('surfaces an assistant rule without requiring a type filter', async () => {
      const query = 'commit format';
      await add(projectId, 'commit-conventions', 'Commit message conventions',
        'Commit Message Convention. Follow these conventions when writing commit messages.',
        'assistant-rule');
      await add(projectId, 'commit-history', 'Commit history notes',
        'A historical list of repository commits.', 'assistant-note');

      for (const scoped of [false, true]) {
        const body = await search(query, scoped);
        expect(body.pagination.total_count).toBe(2);
        expect(handles(body)[0]).toBe('commit-conventions');
      }
    });

    it('leaves an exact handle typed with spaces as a one-row lookup', async () => {
      await add(projectId, 'ctx-db-schema', 'Schema reference', 'Identifier lookup text.');
      const body = await search('Ctx DB Schema', false);
      expect(body.pagination.total_count).toBe(1);
      expect(handles(body)).toEqual(['ctx-db-schema']);
    });

    it('only expands one strict hit to a multi-token natural-language query', () => {
      expect(shouldExpandSparseStrictQuery(q, 1)).toBe(true);
      expect(shouldExpandSparseStrictQuery(q, 2)).toBe(false);
      expect(shouldExpandSparseStrictQuery('ctx-db-schema', 1)).toBe(false);
      expect(shouldExpandSparseStrictQuery('a b', 1)).toBe(false);
    });
  });

  describe('both routes recover the same results', () => {
    it('recovers a truncated hyphenated query', async () => {
      // Strict search finds nothing (no such phrase); the fallback tokenizes to
      // flum:* and pipel:*, which prefix-match the stored words.
      const g = handles(await search('flum-pipel', false));
      const s = handles(await search('flum-pipel', true));
      expect(g).toContain('flumox-pipeline-runner');
      expect(s).toEqual(g);
    });

    it('recovers a truncated single term', async () => {
      const g = handles(await search('quibn', false));
      const s = handles(await search('quibn', true));
      expect(g).toContain('quibnar-notes');
      expect(s).toEqual(g);
    });

    it('agrees on total_count for a fallback result', async () => {
      const g = await search('flum-pipel', false);
      const s = await search('flum-pipel', true);
      expect(s.pagination.total_count).toBe(g.pagination.total_count);
      expect(s.pagination.total_count).toBe(s.memories.length);
    });

    it('returns nothing on both routes when the fallback also misses', async () => {
      const g = handles(await search('zzzznomatchzzzz', false));
      const s = handles(await search('zzzznomatchzzzz', true));
      expect(g).toEqual([]);
      expect(s).toEqual([]);
    });
  });

  describe('the fallback respects filters and scope', () => {
    it('does not bypass a type filter', async () => {
      // quibnar-notes is an assistant-note, so a context filter must exclude it
      // even though the fallback would otherwise match it.
      for (const scoped of [false, true]) {
        const hs = handles(await search('quibn', scoped, '&type=context'));
        expect(hs).not.toContain('quibnar-notes');
      }
    });

    it('does not leak other projects into the scoped route', async () => {
      const otherRes = await app.inject({
        method: 'POST', url: '/api/projects', payload: { handle: 'fb-other', name: 'FB Other' },
      });
      const otherId = JSON.parse(otherRes.payload).project.id;
      await app.inject({
        method: 'POST', url: `/api/projects/${otherId}/memories`,
        payload: { handle: 'flumox-elsewhere', title: 'Flumox elsewhere', content: 'Another flumox pipeline mention.', type: 'context', parent_type: 'knowledge' },
      });
      const scoped = handles(await search('flum-pipel', true));
      expect(scoped).toContain('flumox-pipeline-runner');
      expect(scoped).not.toContain('flumox-elsewhere');
    });

    it('does not bypass the pinned filter', async () => {
      // The global fallback previously rebuilt only project/type/status, so
      // every other strict filter was silently dropped on the fallback path.
      for (const scoped of [false, true]) {
        const unfiltered = await search('flum-pipel', scoped);
        expect(unfiltered.memories.length).toBeGreaterThan(0);
        const pinnedOnly = await search('flum-pipel', scoped, '&pinned=true');
        expect(handles(pinnedOnly), `pinned filter, scoped=${scoped}`).toEqual([]);
      }
    });

    it('does not bypass the min_length filter', async () => {
      for (const scoped of [false, true]) {
        const unfiltered = await search('flum-pipel', scoped);
        expect(unfiltered.memories.length).toBeGreaterThan(0);
        // Every fixture body is far under 5000 chars.
        const long = await search('flum-pipel', scoped, '&min_length=5000');
        expect(handles(long), `min_length filter, scoped=${scoped}`).toEqual([]);
      }
    });

    it('applies knowledge-family expansion on the fallback path', async () => {
      // type=knowledge must expand to its children (context/pattern/commands).
      // flumox-pipeline-runner is a context memory; quibnar-notes is an
      // assistant-note and must stay out.
      for (const scoped of [false, true]) {
        const hs = handles(await search('flum-pipel', scoped, '&type=knowledge'));
        expect(hs, `knowledge family, scoped=${scoped}`).toContain('flumox-pipeline-runner');
      }
      for (const scoped of [false, true]) {
        const hs = handles(await search('quibn', scoped, '&type=knowledge'));
        expect(hs, `knowledge family excludes notes, scoped=${scoped}`).not.toContain('quibnar-notes');
      }
    });

    it('does not surface hidden projects through the unscoped global fallback', async () => {
      const hiddenRes = await app.inject({
        method: 'POST', url: '/api/projects', payload: { handle: 'fb-hidden', name: 'FB Hidden' },
      });
      const hiddenId = JSON.parse(hiddenRes.payload).project.id;
      await app.inject({
        method: 'POST', url: `/api/projects/${hiddenId}/memories`,
        payload: { handle: 'flumox-hidden', title: 'Flumox hidden', content: 'A hidden flumox pipeline mention.', type: 'context', parent_type: 'knowledge' },
      });
      // projects.hidden is a comma-separated handle list, not JSON.
      await client.query(
        `INSERT INTO settings (key, value, value_type) VALUES ('projects.hidden', $1, 'string')
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        ['fb-hidden'],
      );
      try {
        // Unscoped global search: the strict pass excludes hidden projects, and
        // the fallback must not reintroduce them.
        const res = await app.inject({
          method: 'GET', url: `/api/memories?q=${encodeURIComponent('flum-pipel')}&compact=true&limit=20`,
        });
        expect(res.statusCode).toBe(200);
        const hs = handles(JSON.parse(res.payload));
        expect(hs).toContain('flumox-pipeline-runner');
        expect(hs).not.toContain('flumox-hidden');
      } finally {
        await client.query(`DELETE FROM settings WHERE key = 'projects.hidden'`);
      }
    });

    it('runs without error in content search mode', async () => {
      // buildFallbackPlan used to push one tag placeholder per token
      // unconditionally while only mode=all emitted the branch referencing
      // them. In content mode those placeholders went unused and Postgres
      // rejected the statement outright — a live 500, not a wrong result.
      for (const scoped of [false, true]) {
        const body = await search('flum-pipel', scoped, '&search_mode=content');
        expect(handles(body), `content mode, scoped=${scoped}`).toContain('flumox-pipeline-runner');
      }
    });

    it('does not bypass the tag filter', async () => {
      // The scoped fallback applied tag/handle/name nowhere, so a tag matching
      // nothing still returned every fallback row.
      for (const scoped of [false, true]) {
        const unfiltered = await search('flum-pipel', scoped);
        expect(unfiltered.memories.length).toBeGreaterThan(0);
        const tagged = await search('flum-pipel', scoped, '&tag=no-such-tag-here');
        expect(handles(tagged), `tag filter, scoped=${scoped}`).toEqual([]);
      }
    });

    it('honors a tag filter that does match', async () => {
      const row = await client.query<{ id: string }>(
        'SELECT id FROM memories WHERE handle = $1', ['flumox-pipeline-runner'],
      );
      await app.inject({
        method: 'PATCH', url: `/api/projects/${projectId}/memories/${row.rows[0].id}`,
        payload: { tags: ['blorp'] },
      });
      for (const scoped of [false, true]) {
        const hs = handles(await search('flum-pipel', scoped, '&tag=blorp'));
        expect(hs, `matching tag, scoped=${scoped}`).toContain('flumox-pipeline-runner');
      }
    });

    it('does not bypass the handle filter', async () => {
      for (const scoped of [false, true]) {
        const hs = handles(await search('flum-pipel', scoped, '&handle=quibnar-notes'));
        // quibnar-notes does not match the fallback tokens, so the filter must
        // produce an empty result rather than the unfiltered fallback rows.
        expect(hs, `handle filter, scoped=${scoped}`).toEqual([]);
      }
    });

    it('does not bypass the name filter', async () => {
      for (const scoped of [false, true]) {
        const hs = handles(await search('flum-pipel', scoped, '&name=Quibnar%20notes'));
        expect(hs, `name filter, scoped=${scoped}`).toEqual([]);
      }
    });

    it('does not run in tags-only mode', async () => {
      // With title/content/chunk branches excluded the fallback would have no
      // branch at all, which Postgres rejects. It must return cleanly instead.
      for (const scoped of [false, true]) {
        const body = await search('quibn', scoped, '&search_mode=tags');
        expect(handles(body)).toEqual([]);
        expect(body.pagination.total_count).toBe(0);
      }
    });
  });
});
