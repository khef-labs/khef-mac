import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import dbxRoutes from '../../src/routes/dbx';

/**
 * Saved-query folders: connection → folder → saved query grouping.
 * Deliberate divergences from kapi folders under test here:
 *   - folder_id is nullable (Ungrouped)
 *   - deleting a folder SET NULLs its queries instead of cascading
 */
describe('dbx saved query folders', () => {
  let app: FastifyInstance;
  let client: Client;
  let connectionId: string;
  let otherConnectionId: string;

  beforeAll(async () => {
    app = Fastify();
    app.register(dbxRoutes, { prefix: '/api/dbx' });
    await app.ready();
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
  });

  afterAll(async () => {
    await client.end();
    await app.close();
  });

  beforeEach(async () => {
    await client.query(
      `DELETE FROM dbx.connections WHERE name IN ('folders-test', 'folders-test-other')`
    );
    const conn = await client.query(
      `INSERT INTO dbx.connections (name, driver, config) VALUES ('folders-test', 'postgres', '{}') RETURNING id`
    );
    connectionId = conn.rows[0].id;
    const other = await client.query(
      `INSERT INTO dbx.connections (name, driver, config) VALUES ('folders-test-other', 'postgres', '{}') RETURNING id`
    );
    otherConnectionId = other.rows[0].id;
  });

  const createFolder = async (name: string, connId = connectionId) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/dbx/saved-query-folders',
      payload: { connection_id: connId, name },
    });
    return res;
  };

  const createQuery = async (handle: string, extra: Record<string, unknown> = {}) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/dbx/saved-queries',
      payload: {
        connection_id: connectionId,
        name: handle,
        handle,
        sql: 'SELECT 1',
        owner_session_id: 'folders-test-session',
        ...extra,
      },
    });
    return res;
  };

  it('creates folders and rejects duplicates case-insensitively', async () => {
    const res = await createFolder('Session summary');
    expect(res.statusCode).toBe(201);
    const folder = JSON.parse(res.payload).folder;
    expect(folder.name).toBe('Session summary');

    const dup = await createFolder('SESSION SUMMARY');
    expect(dup.statusCode).toBe(409);

    // Same name on another connection is fine.
    const elsewhere = await createFolder('Session summary', otherConnectionId);
    expect(elsewhere.statusCode).toBe(201);
  });

  it('files queries on create, validates cross-connection folders', async () => {
    const folder = JSON.parse((await createFolder('kdag')).payload).folder;

    const ok = await createQuery('q-in-folder', { folder_id: folder.id });
    expect(ok.statusCode).toBe(201);
    expect(JSON.parse(ok.payload).saved_query.folder_id).toBe(folder.id);

    const foreign = JSON.parse(
      (await createFolder('foreign', otherConnectionId)).payload
    ).folder;
    const bad = await createQuery('q-wrong-conn', { folder_id: foreign.id });
    expect(bad.statusCode).toBe(400);
    expect(JSON.parse(bad.payload).error).toMatch(/different connection/);
  });

  it('moves queries between folders and back to Ungrouped via PATCH', async () => {
    const folder = JSON.parse((await createFolder('kdag')).payload).folder;
    const q = JSON.parse((await createQuery('q-move')).payload).saved_query;
    expect(q.folder_id).toBeNull();

    const move = await app.inject({
      method: 'PATCH',
      url: `/api/dbx/saved-queries/${q.id}`,
      payload: { folder_id: folder.id },
    });
    expect(move.statusCode).toBe(200);
    expect(JSON.parse(move.payload).saved_query.folder_id).toBe(folder.id);

    const ungroup = await app.inject({
      method: 'PATCH',
      url: `/api/dbx/saved-queries/${q.id}`,
      payload: { folder_id: null },
    });
    expect(ungroup.statusCode).toBe(200);
    expect(JSON.parse(ungroup.payload).saved_query.folder_id).toBeNull();
  });

  it('deleting a folder keeps its queries and moves them to Ungrouped', async () => {
    const folder = JSON.parse((await createFolder('doomed')).payload).folder;
    const q = JSON.parse(
      (await createQuery('q-survivor', { folder_id: folder.id })).payload
    ).saved_query;

    const del = await app.inject({
      method: 'DELETE',
      url: `/api/dbx/saved-query-folders/${folder.id}`,
    });
    expect(del.statusCode).toBe(204);

    const row = await client.query(
      'SELECT folder_id FROM dbx.saved_queries WHERE id = $1',
      [q.id]
    );
    expect(row.rows[0].folder_id).toBeNull();
  });

  it('lists folders with query counts and renames them', async () => {
    const folder = JSON.parse((await createFolder('kdag')).payload).folder;
    await createQuery('q-a', { folder_id: folder.id });
    await createQuery('q-b', { folder_id: folder.id });

    const list = await app.inject({
      method: 'GET',
      url: `/api/dbx/saved-query-folders?connection_id=${connectionId}`,
    });
    const folders = JSON.parse(list.payload).folders;
    expect(folders).toHaveLength(1);
    expect(folders[0].query_count).toBe(2);

    const rename = await app.inject({
      method: 'PATCH',
      url: `/api/dbx/saved-query-folders/${folder.id}`,
      payload: { name: 'kdag diagnostics' },
    });
    expect(rename.statusCode).toBe(200);
    expect(JSON.parse(rename.payload).folder.name).toBe('kdag diagnostics');
  });
});
