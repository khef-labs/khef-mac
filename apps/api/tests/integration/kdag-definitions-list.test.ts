import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { setupTestDb, TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import kdagDefinitionsRoutes from '../../src/routes/kdag-definitions';

// The Jobs page filter dropdown and the kdag landing list are "show me every
// definition" surfaces — they ask for the ceiling instead of paginating. When
// the route's ceiling was 100 and its default 20, a caller that omitted `limit`
// silently saw only the first 20 by name, making later definitions
// unfilterable even though jobs existed for them.

describe('GET /api/kdag/definitions pagination', () => {
  let app: FastifyInstance;
  let client: Client;

  const mkKey = (i: number) => `zz-limit-probe-${String(i).padStart(3, '0')}`;
  const PROBE_COUNT = 25;

  beforeAll(async () => {
    await setupTestDb();
    app = Fastify();
    app.register(kdagDefinitionsRoutes, { prefix: '/api/kdag/definitions' });
    await app.ready();
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
  });

  afterAll(async () => {
    await client.query(`DELETE FROM kdag.job_definitions WHERE key LIKE 'zz-limit-probe-%'`);
    await client.end();
    await app.close();
  });

  beforeEach(async () => {
    await client.query(`DELETE FROM kdag.job_definitions WHERE key LIKE 'zz-limit-probe-%'`);
    // Names sort after every seeded definition, so these land at the tail.
    for (let i = 0; i < PROBE_COUNT; i++) {
      await client.query(
        `INSERT INTO kdag.job_definitions (key, name, description, is_system)
         VALUES ($1, $2, 'limit probe', false)`,
        [mkKey(i), `ZZ Limit Probe ${String(i).padStart(3, '0')}`]
      );
    }
  });

  it('defaults to 20 rows but reports the true total', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/kdag/definitions?sort=name&order=asc' });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);

    expect(body.definitions).toHaveLength(20);
    // The total is honest even though the page is short — this mismatch is
    // exactly what made the truncation invisible to callers.
    expect(body.pagination.total_count).toBeGreaterThan(20);
    expect(body.pagination.has_more).toBe(true);
  });

  it('honors a limit above the old 100 ceiling', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/kdag/definitions?sort=name&order=asc&limit=500' });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);

    expect(body.pagination.limit).toBe(500);
    // Every probe row must be present — a clamped ceiling would drop the tail.
    const keys = new Set(body.definitions.map((d: { key: string }) => d.key));
    for (let i = 0; i < PROBE_COUNT; i++) {
      expect(keys.has(mkKey(i))).toBe(true);
    }
    expect(body.definitions).toHaveLength(body.pagination.total_count);
    expect(body.pagination.has_more).toBe(false);
  });

  it('clamps absurd limits rather than letting them through', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/kdag/definitions?limit=99999' });
    const body = JSON.parse(res.payload);
    expect(body.pagination.limit).toBe(500);
  });

  it('gets the same definition by key and UUID', async () => {
    const key = mkKey(0);
    const { rows: [{ id }] } = await client.query<{ id: string }>(
      'SELECT id FROM kdag.job_definitions WHERE key = $1',
      [key]
    );

    const byKey = await app.inject({ method: 'GET', url: `/api/kdag/definitions/${key}` });
    const byId = await app.inject({ method: 'GET', url: `/api/kdag/definitions/${id}` });

    expect(byKey.statusCode).toBe(200);
    expect(byId.statusCode).toBe(200);
    expect(byId.json()).toEqual(byKey.json());
    expect(byId.json().definition).toMatchObject({ id, key });
  });
});
