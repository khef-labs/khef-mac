/**
 * Integration tests for the DBX autocomplete completion-schema endpoint.
 *
 * GET /api/dbx/connections/:id/completion-schema returns a nested
 * schema -> table/view -> column-names map, sourced from a single pg_catalog
 * introspection query (not executeQuery, so no row cap and no query_history).
 *
 * Covers:
 *   - happy path: known public tables/columns appear, grouped by schema
 *   - views are included alongside base tables
 *   - same-named tables in different schemas stay separate (no flat-key collision)
 *   - the endpoint writes NO dbx.query_history row
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { setupTestDb, TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import dbxRoutes from '../../src/routes/dbx';

interface CompletionSchema {
  schemas: Record<string, Record<string, string[]>>;
}

describe('DBX completion-schema endpoint', () => {
  let app: FastifyInstance;
  let client: Client;
  let connectionId: string;

  beforeAll(async () => {
    await setupTestDb();
    app = Fastify();
    app.register(dbxRoutes, { prefix: '/api/dbx' });
    await app.ready();

    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();

    // Listing connections also gives syncBuiltinConnection (fired on register)
    // time to repoint the builtin connection at the test DB.
    const res = await app.inject({ method: 'GET', url: '/api/dbx/connections' });
    const body = JSON.parse(res.payload);
    const builtin = body.connections.find((c: any) => c.is_builtin) ?? body.connections[0];
    connectionId = builtin.id;
  });

  afterAll(async () => {
    await client.end();
    await app.close();
  });

  beforeEach(async () => {
    await client.query('DELETE FROM dbx.query_history');
    // A schema with a table name that collides with a public table, to prove
    // schemas stay separate in the nested map.
    await client.query('CREATE SCHEMA IF NOT EXISTS dbx_test_ns');
    await client.query('DROP TABLE IF EXISTS dbx_test_ns.memories');
    await client.query(
      'CREATE TABLE dbx_test_ns.memories (other_col text, second_col int)'
    );
    await client.query('DROP VIEW IF EXISTS dbx_test_ns.a_view');
    await client.query('CREATE VIEW dbx_test_ns.a_view AS SELECT 1 AS view_col');
  });

  it('returns known public tables and their columns grouped by schema', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/dbx/connections/${connectionId}/completion-schema`,
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload) as CompletionSchema;

    expect(body.schemas).toBeTruthy();
    expect(body.schemas.public).toBeTruthy();
    expect(body.schemas.public.memories).toEqual(
      expect.arrayContaining(['id', 'title', 'content'])
    );
    // Column order follows ordinal position — id is the first column.
    expect(body.schemas.public.memories[0]).toBe('id');
  });

  it('includes views alongside base tables', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/dbx/connections/${connectionId}/completion-schema`,
    });
    const body = JSON.parse(res.payload) as CompletionSchema;
    expect(body.schemas.dbx_test_ns.a_view).toEqual(['view_col']);
  });

  it('keeps same-named tables in different schemas separate (nested, no collision)', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/dbx/connections/${connectionId}/completion-schema`,
    });
    const body = JSON.parse(res.payload) as CompletionSchema;

    // public.memories and dbx_test_ns.memories are distinct entries with
    // distinct column sets — proving the nested shape avoids flat-key collisions.
    expect(body.schemas.public.memories).toEqual(expect.arrayContaining(['id', 'title']));
    expect(body.schemas.dbx_test_ns.memories).toEqual(['other_col', 'second_col']);
    expect(body.schemas.public.memories).not.toContain('other_col');
  });

  it('omits system schemas', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/dbx/connections/${connectionId}/completion-schema`,
    });
    const body = JSON.parse(res.payload) as CompletionSchema;
    expect(body.schemas.pg_catalog).toBeUndefined();
    expect(body.schemas.information_schema).toBeUndefined();
  });

  it('writes no dbx.query_history row (introspection, not a user query)', async () => {
    const before = await client.query('SELECT count(*)::int AS n FROM dbx.query_history');
    expect(before.rows[0].n).toBe(0);

    await app.inject({
      method: 'GET',
      url: `/api/dbx/connections/${connectionId}/completion-schema`,
    });

    const after = await client.query('SELECT count(*)::int AS n FROM dbx.query_history');
    expect(after.rows[0].n).toBe(0);
  });
});
