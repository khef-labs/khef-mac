import { describe, it, expect } from 'vitest';
import { handleTool, getTools } from '../../mcp-server/src/tools/memories';
import { formatSearchResults } from '../../mcp-server/src/formatters/memories';
import { KhefClient } from '../../mcp-server/src/clients/khef-client';

/**
 * MCP `search_memories` retrieval mode, and how results are rendered.
 *
 * These cover a layer the API suites structurally cannot reach. Every route
 * test could pass while the MCP tool kept calling the legacy vector endpoint,
 * dropped a forwarded filter, or rendered a degraded search as a complete one —
 * the tool is a separate consumer with its own client and its own formatter.
 *
 * Pure unit tests: a fake client records what it was asked for. No database and
 * no embed sidecar.
 */

/** Records calls so the test can assert what the tool actually forwarded. */
function fakeClient(result: any = { memories: [], pagination: { total_count: 0 } }) {
  const calls = {
    searchMemories: [] as Array<{ projectId: string | undefined; options: any }>,
    semanticSearch: [] as any[],
  };
  return {
    calls,
    async searchMemories(projectId: string | undefined, options: any) {
      calls.searchMemories.push({ projectId, options });
      return result;
    },
    async semanticSearch(args: any) {
      calls.semanticSearch.push(args);
      return result;
    },
  } as any;
}

const run = (args: Record<string, unknown>, client: any) =>
  handleTool('search_memories', args, client, {} as any);

describe('MCP search_memories — retrieval mode', () => {
  describe('tool definition', () => {
    it('offers all three retrieval modes', () => {
      const tool = getTools().find((t: any) => t.name === 'search_memories');
      expect(tool).toBeTruthy();
      const modeProp = (tool!.inputSchema as any).properties.mode;
      expect(modeProp.enum).toEqual(['keyword', 'semantic', 'hybrid']);
    });
  });

  describe('every mode uses the memory search routes', () => {
    it('routes semantic through searchMemories, never semanticSearch', async () => {
      // The legacy /api/vector/search path accepts only project and type, so a
      // semantic search through it silently ignored tag, status, handle, name,
      // and pinned, and could not paginate.
      const client = fakeClient();
      await run({ q: 'widget', mode: 'semantic' }, client);

      expect(client.calls.semanticSearch).toHaveLength(0);
      expect(client.calls.searchMemories).toHaveLength(1);
      expect(client.calls.searchMemories[0].options.mode).toBe('semantic');
    });

    it('routes hybrid through searchMemories', async () => {
      const client = fakeClient();
      await run({ q: 'widget', mode: 'hybrid' }, client);

      expect(client.calls.semanticSearch).toHaveLength(0);
      expect(client.calls.searchMemories[0].options.mode).toBe('hybrid');
    });

    it('defaults to keyword when mode is omitted', async () => {
      const client = fakeClient();
      await run({ q: 'widget' }, client);

      expect(client.calls.searchMemories[0].options.mode).toBe('keyword');
    });
  });

  describe('filters and pagination are forwarded in every mode', () => {
    for (const mode of ['keyword', 'semantic', 'hybrid']) {
      it(`forwards filters and pagination in ${mode} mode`, async () => {
        const client = fakeClient();
        await run({
          q: 'widget', mode,
          project_id: 'p1', type: 'context', tag: 'keepme', status: 'current',
          handle: 'widget-guide', name: 'Widget guide', pinned: true,
          limit: 5, offset: 10,
        }, client);

        const { projectId, options } = client.calls.searchMemories[0];
        expect(projectId).toBe('p1');
        expect(options).toMatchObject({
          q: 'widget', mode, type: 'context', tag: 'keepme', status: 'current',
          handle: 'widget-guide', name: 'Widget guide', pinned: true,
          limit: 5, offset: 10,
        });
      });
    }
  });

  describe('validation', () => {
    it('requires q for semantic and hybrid', async () => {
      for (const mode of ['semantic', 'hybrid']) {
        const client = fakeClient();
        await expect(run({ mode }, client)).rejects.toThrow(/q \(query\) is required/);
        // And nothing was requested from the API.
        expect(client.calls.searchMemories).toHaveLength(0);
      }
    });

    it('allows keyword mode with no query', async () => {
      const client = fakeClient();
      await run({ mode: 'keyword' }, client);
      expect(client.calls.searchMemories).toHaveLength(1);
    });
  });
});

describe('KhefClient.searchMemories — mode reaches the URL', () => {
  /**
   * The serialization boundary, one layer below the handler tests above.
   *
   * Those fake `client.searchMemories`, so they prove handleTool passes `mode`
   * into the client and nothing more. Deleting the single line that writes the
   * query parameter leaves all of them green while a live semantic or hybrid
   * search reaches the route with no mode at all and silently executes keyword
   * — the exact failure this whole phase exists to prevent, reintroduced at the
   * last hop.
   */
  class CapturingClient extends KhefClient {
    paths: string[] = [];
    async request(path: string): Promise<any> {
      this.paths.push(path);
      return { memories: [], pagination: { total_count: 0 } };
    }
    // Bypass the network lookup a handle/UUID would otherwise trigger.
    async resolveProjectId(identifier: string): Promise<string> {
      return identifier;
    }
  }

  const client = () => new CapturingClient('http://localhost:3201');

  for (const mode of ['semantic', 'hybrid'] as const) {
    it(`serializes mode=${mode} on the global route`, async () => {
      const c = client();
      await c.searchMemories(undefined, { q: 'widget', mode });

      expect(c.paths).toHaveLength(1);
      expect(c.paths[0]).toMatch(/^\/api\/memories\?/);
      expect(c.paths[0]).toContain(`mode=${mode}`);
    });

    it(`serializes mode=${mode} on the project-scoped route`, async () => {
      const c = client();
      const projectId='00000000-0000-7000-8000-d8e010a2a2c0';
      await c.searchMemories(projectId, { q: 'widget', mode });

      expect(c.paths[0].split('?')[0]).toBe(`/api/projects/${projectId}/memories`);
      expect(c.paths[0]).toContain(`mode=${mode}`);
    });
  }

  it('omits the parameter entirely when mode is not given', async () => {
    // Absent must mean absent, not `mode=` or `mode=undefined`, so the route's
    // enum validation is never triggered by a caller that did not ask for one.
    const c = client();
    await c.searchMemories(undefined, { q: 'widget' });

    expect(c.paths[0]).not.toContain('mode=');
  });

  it('serializes mode alongside the other filters', async () => {
    const c = client();
    await c.searchMemories(undefined, {
      q: 'widget', mode: 'hybrid', type: 'context', tag: 'keepme',
      limit: 5, offset: 10,
    });

    const url = c.paths[0];
    expect(url).toContain('mode=hybrid');
    expect(url).toContain('type=context');
    expect(url).toContain('tag=keepme');
    expect(url).toContain('limit=5');
    expect(url).toContain('offset=10');
  });
});

describe('formatSearchResults — search_meta and inexact counts', () => {
  const body = (over: any = {}) => ({
    memories: [
      { id: '1', handle: 'a-note', title: 'A', type: 'context', status: 'current' },
      { id: '2', handle: 'b-note', title: 'B', type: 'context', status: 'current' },
    ],
    pagination: { total_count: 102, limit: 2, offset: 0, has_more: true, ...over.pagination },
    ...(over.search_meta ? { search_meta: over.search_meta } : {}),
  });

  it('marks an inexact total with a trailing +', async () => {
    const out = formatSearchResults(body({ pagination: { total_count_is_exact: false } }), 'widget');
    expect(out).toContain('102+ total');
  });

  it('does NOT print a page total when the count is inexact', async () => {
    // `total` is a lower bound from a bounded candidate window, so dividing it
    // by the page size presents a floor as a ceiling — a worse error than the
    // raw number, because "Page 1 of 51" looks authoritative.
    const out = formatSearchResults(body({ pagination: { total_count_is_exact: false } }), 'widget');
    expect(out).not.toMatch(/Page \d+ of \d+/);
    expect(out).toMatch(/Page 1 \(2 per page, more results available/);
    expect(out).toContain('next offset 2');
  });

  it('keeps Page X of Y for an exact keyword count', async () => {
    const out = formatSearchResults(body(), 'widget');
    expect(out).toMatch(/Page 1 of 51/);
    expect(out).not.toContain('102+');
  });

  it('announces degradation with its reason', async () => {
    // A degraded hybrid search otherwise looks like a complete answer, so a
    // caller would conclude the corpus has nothing rather than that retrieval
    // was impaired.
    const out = formatSearchResults(body({
      search_meta: {
        requested_mode: 'hybrid', executed_mode: 'keyword',
        degraded: true, reason: 'semantic_timeout', failure_stage: 'embedding',
      },
    }), 'widget');

    expect(out).toContain('Semantic retrieval unavailable (semantic_timeout; stage: embedding)');
  });

  it('announces an exact-identifier short circuit', async () => {
    const out = formatSearchResults(body({
      search_meta: {
        requested_mode: 'hybrid', executed_mode: 'keyword',
        degraded: false, exact_identifier_short_circuit: true,
      },
    }), 'widget-guide');

    expect(out).toContain('Exact identifier match');
    // Not a degradation, so it must not claim one.
    expect(out).not.toContain('unavailable');
  });

  it('says nothing extra for an ordinary keyword search', async () => {
    const out = formatSearchResults(body(), 'widget');
    expect(out).not.toContain('Semantic retrieval unavailable');
    expect(out).not.toContain('Exact identifier match');
  });
});
