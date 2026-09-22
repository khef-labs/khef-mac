import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { TEST_DATABASE_URL } from '../setup';

// Set env before importing routes so db client uses correct URL
process.env.DATABASE_URL = TEST_DATABASE_URL;

import memoryRoutes from '../../src/routes/memories';
import projectMemoryRoutes from '../../src/routes/project-memories';
import projectRoutes from '../../src/routes/projects';
import projectKnowledgeRoutes from '../../src/routes/project-knowledge';

/**
 * synced_claude / synced_codex are computed flags on memory list responses.
 * They tell the UI which memories `db:seed:sync` actually writes to disk, so
 * they must track the same predicates the sync routes use:
 *
 *   Claude — assistant-rule, commands, context, pattern; opt-out via
 *            sync_to_claude='false'; deprecated excluded.
 *   Codex  — assistant-rule only; opt-in via sync_to_codex='true';
 *            deprecated excluded.
 */
describe('Memory sync flags (synced_claude / synced_codex)', () => {
  let app: FastifyInstance;
  let client: Client;
  let projectId: string;

  const createMemory = async (
    handle: string,
    type: string,
    extra: Record<string, unknown> = {},
  ): Promise<string> => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/memories`,
      payload: { handle, title: `Memory ${handle}`, content: 'body', type, ...extra },
    });
    expect(res.statusCode).toBe(201);
    return JSON.parse(res.body).memory.id;
  };

  /**
   * Knowledge children (commands / context / pattern) cannot be created through
   * POST /memories — they have dedicated upsert endpoints. Returns the memory id.
   */
  const createKnowledge = async (
    kind: 'commands' | 'context' | 'patterns',
    handle: string,
  ): Promise<string> => {
    const url =
      kind === 'commands'
        ? `/api/projects/${projectId}/knowledge/commands`
        : `/api/projects/${projectId}/knowledge/${kind}/${handle}`;
    const payload =
      kind === 'commands'
        ? { content: 'body' }
        : { title: `Memory ${handle}`, content: 'body' };
    const res = await app.inject({ method: 'PUT', url, payload });
    expect(res.statusCode, `${kind} ${handle}: ${res.body}`).toBeLessThan(300);
    const body = JSON.parse(res.body);
    return body.memory?.id ?? body.id;
  };

  const setStatus = async (memoryId: string, status: string) => {
    const res = await app.inject({
      method: 'PUT',
      url: `/api/projects/${projectId}/memories/${memoryId}/status`,
      payload: { status },
    });
    expect(res.statusCode, res.body).toBe(200);
  };

  const setMeta = async (memoryId: string, field: string, value: string) => {
    const res = await app.inject({
      method: 'PUT',
      url: `/api/memories/${memoryId}/metadata/${field}`,
      payload: { value },
    });
    expect(res.statusCode).toBe(200);
  };

  /** Map handle -> { synced_claude, synced_codex } from a list response. */
  const listFlags = async (compact: boolean) => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/projects/${projectId}/memories?compact=${compact}&limit=100`,
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    const map = new Map<string, { claude: boolean; codex: boolean }>();
    for (const m of body.memories) {
      map.set(m.handle, { claude: m.synced_claude, codex: m.synced_codex });
    }
    return map;
  };

  beforeAll(async () => {
    app = Fastify();
    app.register(projectRoutes, { prefix: '/api/projects' });
    app.register(projectMemoryRoutes, { prefix: '/api/projects/:projectId/memories' });
    app.register(memoryRoutes, { prefix: '/api/memories' });
    app.register(projectKnowledgeRoutes, { prefix: '/api/projects/:projectId/knowledge' });
    await app.ready();

    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
  });

  afterAll(async () => {
    await client.end();
    await app.close();
  });

  beforeEach(async () => {
    await client.query('TRUNCATE projects CASCADE');
    await client.query('TRUNCATE memory_metadata CASCADE');

    const res = await app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { name: 'Sync Flags Project', handle: 'sync-flags' },
    });
    projectId = JSON.parse(res.body).project.id;
  });

  it('marks knowledge types and rules as Claude-synced by default', async () => {
    await createMemory('a-rule', 'assistant-rule');
    await createKnowledge('context', 'ctx-a');
    await createKnowledge('patterns', 'pattern-a');
    await createKnowledge('commands', 'project-commands');

    const flags = await listFlags(false);
    for (const handle of ['a-rule', 'ctx-a', 'pattern-a', 'project-commands']) {
      expect(flags.get(handle)?.claude, handle).toBe(true);
    }
  });

  it('does not mark non-synced types as Claude-synced', async () => {
    await createMemory('a-note', 'assistant-note');
    await createMemory('a-decision', 'decision');
    await createMemory('a-todo', 'assistant-todo');

    const flags = await listFlags(false);
    for (const handle of ['a-note', 'a-decision', 'a-todo']) {
      expect(flags.get(handle)?.claude, handle).toBe(false);
      expect(flags.get(handle)?.codex, handle).toBe(false);
    }
  });

  it('honors the sync_to_claude opt-out', async () => {
    const id = await createKnowledge('context', 'ctx-opted-out');
    await setMeta(id, 'sync_to_claude', 'false');

    const flags = await listFlags(false);
    expect(flags.get('ctx-opted-out')?.claude).toBe(false);
  });

  it('treats sync_to_claude=true the same as an absent value', async () => {
    const id = await createKnowledge('patterns', 'pattern-explicit-true');
    await setMeta(id, 'sync_to_claude', 'true');

    const flags = await listFlags(false);
    expect(flags.get('pattern-explicit-true')?.claude).toBe(true);
  });

  it('marks Codex sync only for opted-in assistant-rule memories', async () => {
    const ruleIn = await createMemory('codex-rule', 'assistant-rule');
    await setMeta(ruleIn, 'sync_to_codex', 'true');
    await createMemory('plain-rule', 'assistant-rule');
    // Knowledge types never reach Codex, even when flagged.
    const ctx = await createKnowledge('context', 'ctx-codex');
    await setMeta(ctx, 'sync_to_codex', 'true');

    const flags = await listFlags(false);
    expect(flags.get('codex-rule')?.codex).toBe(true);
    expect(flags.get('plain-rule')?.codex).toBe(false);
    expect(flags.get('ctx-codex')?.codex).toBe(false);
  });

  it('excludes deprecated memories from both surfaces', async () => {
    const id = await createMemory('dead-rule', 'assistant-rule');
    await setStatus(id, 'deprecated');
    await setMeta(id, 'sync_to_codex', 'true');

    const flags = await listFlags(false);
    expect(flags.get('dead-rule')?.claude).toBe(false);
    expect(flags.get('dead-rule')?.codex).toBe(false);
  });

  it('returns the same flags in compact responses', async () => {
    const ruleId = await createMemory('both-rule', 'assistant-rule');
    await setMeta(ruleId, 'sync_to_codex', 'true');
    await createKnowledge('patterns', 'pattern-claude-only');
    await createMemory('neither', 'decision');

    const compact = await listFlags(true);
    expect(compact.get('both-rule')).toEqual({ claude: true, codex: true });
    expect(compact.get('pattern-claude-only')).toEqual({ claude: true, codex: false });
    expect(compact.get('neither')).toEqual({ claude: false, codex: false });
  });

  it('reports the full content length, not the excerpt length', async () => {
    // Compact responses ship a ~200-char excerpt, so content_length is the only
    // way a card can tell a short memory from a long one.
    const long = 'x'.repeat(9000);
    await app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/memories`,
      payload: { handle: 'long-note', title: 'Long note', content: long, type: 'assistant-note' },
    });
    await createMemory('short-note', 'assistant-note');

    for (const compact of [true, false]) {
      const res = await app.inject({
        method: 'GET',
        url: `/api/projects/${projectId}/memories?compact=${compact}&limit=100`,
      });
      const body = JSON.parse(res.body);
      const longRow = body.memories.find((m: any) => m.handle === 'long-note');
      const shortRow = body.memories.find((m: any) => m.handle === 'short-note');
      expect(longRow.content_length, `compact=${compact}`).toBe(9000);
      expect(shortRow.content_length, `compact=${compact}`).toBe('body'.length);
    }
  });

  it('filters by min_length in both the plain and search paths', async () => {
    await app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/memories`,
      payload: { handle: 'big-one', title: 'Big searchable note', content: 'x'.repeat(9000), type: 'assistant-note' },
    });
    await app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/memories`,
      payload: { handle: 'small-one', title: 'Small searchable note', content: 'y'.repeat(500), type: 'assistant-note' },
    });

    // Plain listing.
    const plain = await app.inject({
      method: 'GET',
      url: `/api/projects/${projectId}/memories?compact=true&limit=100&min_length=8000`,
    });
    const plainHandles = JSON.parse(plain.body).memories.map((m: any) => m.handle);
    expect(plainHandles).toContain('big-one');
    expect(plainHandles).not.toContain('small-one');

    // Search path — a different query branch, so it needs its own assertion.
    const searched = await app.inject({
      method: 'GET',
      url: `/api/projects/${projectId}/memories?compact=true&limit=100&q=searchable&min_length=8000`,
    });
    const searchHandles = JSON.parse(searched.body).memories.map((m: any) => m.handle);
    expect(searchHandles).toContain('big-one');
    expect(searchHandles).not.toContain('small-one');

    // A non-numeric value is ignored rather than erroring.
    const junk = await app.inject({
      method: 'GET',
      url: `/api/projects/${projectId}/memories?compact=true&limit=100&min_length=abc`,
    });
    expect(junk.statusCode).toBe(200);
    expect(JSON.parse(junk.body).memories.map((m: any) => m.handle)).toContain('small-one');
  });

  it('returns the flags on search results too', async () => {
    const ruleId = await createMemory('searchable-rule', 'assistant-rule');
    await setMeta(ruleId, 'sync_to_codex', 'true');

    const res = await app.inject({
      method: 'GET',
      url: `/api/projects/${projectId}/memories?q=searchable-rule&compact=true`,
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    const hit = body.memories.find((m: any) => m.handle === 'searchable-rule');
    expect(hit).toBeDefined();
    expect(hit.synced_claude).toBe(true);
    expect(hit.synced_codex).toBe(true);
  });
});
