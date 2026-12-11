import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { setupTestDb, TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import memoryRoutes from '../../src/routes/memories';
import projectRoutes from '../../src/routes/projects';
import projectMemoryRoutes from '../../src/routes/project-memories';

/**
 * `id_prefix` combined with a search query.
 *
 * The parameter resolves memories by a leading slice of their UUID, for agents
 * that paste a short prefix. It was applied only on the non-search branch, so
 * passing `q` together with `id_prefix` silently ignored the prefix — a filter
 * bypass of the same class as the ones guarded on the fallback path.
 *
 * It is a FILTER, not an identifier tier: four hex characters can match many
 * memories, so it narrows candidates rather than resolving one. A full UUID
 * passed as `q` still follows exact-identifier behavior, which is covered in
 * the identifier suite.
 */
describe('Memory search — id_prefix with a query', () => {
  let app: FastifyInstance;
  let client: Client;
  let projectId: string;
  let targetId: string;
  let otherId: string;

  const search = async (params: string) => {
    const res = await app.inject({ method: 'GET', url: `/api/memories?${params}` });
    return { status: res.statusCode, body: res.statusCode === 200 ? JSON.parse(res.payload) : null };
  };
  const handles = (body: any) => (body?.memories || []).map((m: any) => m.handle);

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
    const pr = await app.inject({ method: 'POST', url: '/api/projects', payload: { handle: 'idp', name: 'IDP' } });
    projectId = JSON.parse(pr.payload).project.id;

    // These are UUIDv7 and are created milliseconds apart, so they share a long
    // leading hex run — a natural 8-char prefix would match both and the tests
    // would prove nothing. Pin ids that differ in the first nibble instead.
    targetId = '01111111-1111-7111-8111-111111111111';
    otherId = '0222222f-2222-7222-8222-222222222222';
    // Insert stable IDs directly: changing a created memory's primary key is
    // forbidden once URL-index registration references it.
    for (const [id, handle, title, content] of [
      [targetId, 'zarquon-alpha', 'Zarquon alpha', 'The zarquon subsystem, alpha variant.'],
      [otherId, 'zarquon-beta', 'Zarquon beta', 'The zarquon subsystem, beta variant.'],
    ]) {
      const inserted = await client.query(`INSERT INTO memories(id, project_id, handle, title, content, memory_type_id, status_id)
        SELECT $1,$2,$3,$4,$5,t.id,status.id FROM memory_types t
        JOIN memory_types parent ON parent.id=t.parent_id
        JOIN memory_type_statuses status ON status.memory_type_id=t.id AND status.status_value='current'
        WHERE t.name='context' AND parent.name='knowledge'`,
      [id, projectId, handle, title, content]);
      expect(inserted.rowCount).toBe(1);
    }
  });

  it('narrows a query to the memory matching the prefix', async () => {
    const all = await search('q=zarquon&compact=true&limit=20');
    expect(handles(all.body).sort()).toEqual(['zarquon-alpha', 'zarquon-beta']);

    const narrowed = await search(`q=zarquon&id_prefix=${targetId.slice(0, 8)}&compact=true&limit=20`);
    expect(handles(narrowed.body)).toEqual(['zarquon-alpha']);
    expect(narrowed.body.pagination.total_count).toBe(1);
  });

  it('returns nothing when the prefix matches no memory', async () => {
    const res = await search('q=zarquon&id_prefix=ffffffff&compact=true&limit=20');
    expect(handles(res.body)).toEqual([]);
    expect(res.body.pagination.total_count).toBe(0);
  });

  it('keeps total_count and pagination consistent with the rows returned', async () => {
    const res = await search(`q=zarquon&id_prefix=${targetId.slice(0, 8)}&compact=true&limit=20`);
    expect(res.body.pagination.total_count).toBe(res.body.memories.length);
    expect(res.body.pagination.has_more).toBe(false);
  });

  it('cannot be bypassed by the zero-result fallback', async () => {
    // `zarq` matches nothing strictly, so the fallback runs with `zarq:*`.
    // Without the prefix it recovers both rows; with a non-matching prefix it
    // must recover neither.
    const recovered = await search('q=zarq&compact=true&limit=20');
    expect(handles(recovered.body).length).toBeGreaterThan(0);

    const blocked = await search('q=zarq&id_prefix=ffffffff&compact=true&limit=20');
    expect(handles(blocked.body)).toEqual([]);
    expect(blocked.body.pagination.total_count).toBe(0);
  });

  it('narrows the fallback path to the prefixed memory', async () => {
    const res = await search(`q=zarq&id_prefix=${otherId.slice(0, 8)}&compact=true&limit=20`);
    expect(handles(res.body)).toEqual(['zarquon-beta']);
  });

  it('rejects a malformed prefix with 400', async () => {
    for (const bad of ['zz', 'xyz', 'ab']) {
      const res = await search(`q=zarquon&id_prefix=${bad}&compact=true`);
      expect(res.status, `prefix "${bad}"`).toBe(400);
    }
  });

  it('accepts a dashed prefix', async () => {
    // Dashes are stripped for the length check but kept for the LIKE match.
    const dashed = targetId.slice(0, 9); // e.g. "019eac9b-"
    const res = await search(`q=zarquon&id_prefix=${dashed}&compact=true&limit=20`);
    expect(res.status).toBe(200);
    expect(handles(res.body)).toEqual(['zarquon-alpha']);
  });

  it('still filters without a query, as it always did', async () => {
    const res = await search(`id_prefix=${targetId.slice(0, 8)}&compact=true&limit=20`);
    expect(handles(res.body)).toEqual(['zarquon-alpha']);
  });
});
