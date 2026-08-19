import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import dbxRoutes from '../../src/routes/dbx';

/**
 * GET /api/dbx/saved-queries/:id/metabase — the copy-for-Metabase export:
 * :name params rewritten to {{name}} template variables, prefixed by a
 * comment header documenting each declared parameter.
 */
describe('dbx saved query metabase export', () => {
  let app: FastifyInstance;
  let client: Client;
  let connectionId: string;
  let queryId: string;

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
      `DELETE FROM dbx.connections WHERE name = 'metabase-export-test'`
    );
    const conn = await client.query(
      `INSERT INTO dbx.connections (name, driver, config) VALUES ('metabase-export-test', 'postgres', '{}') RETURNING id`
    );
    connectionId = conn.rows[0].id;

    const q = await client.query(
      `INSERT INTO dbx.saved_queries (connection_id, name, handle, sql)
       VALUES ($1, 'Open memories', 'open-memories', $2) RETURNING id`,
      [
        connectionId,
        `SELECT * FROM memories WHERE project = :project AND (:status::text IS NULL OR status = :status)`,
      ]
    );
    queryId = q.rows[0].id;

    await client.query(
      `INSERT INTO dbx.saved_query_params (query_id, name, value_type, required, default_value, options, sort_order)
       VALUES ($1, 'project', 'text', TRUE, NULL, NULL, 0),
              ($1, 'status', 'enum', FALSE, 'open', '["open","done"]'::jsonb, 1)`,
      [queryId]
    );
  });

  it('returns header-documented SQL with {{name}} variables', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/dbx/saved-queries/${queryId}/metabase`,
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);

    expect(body.sql).toContain('-- Exported from khef saved query "Open memories"');
    expect(body.sql).toContain('--   {{project}} — Text, required');
    expect(body.sql).toContain('--   {{status}} — Text, one of: open, done, optional, default: open');
    expect(body.sql).toContain(
      'SELECT * FROM memories WHERE project = {{project}} AND ({{status}}::text IS NULL OR status = {{status}})'
    );
    // No :name tokens survive outside the header.
    const sqlBody = body.sql.split('\n').filter((l: string) => !l.startsWith('--')).join('\n');
    expect(sqlBody).not.toMatch(/(^|[^:]):project\b/);

    expect(body.params).toHaveLength(2);
    expect(body.params[0].name).toBe('project');
  });

  it('404s on an unknown saved query id', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/dbx/saved-queries/00000000-0000-0000-0000-000000000000/metabase',
    });
    expect(res.statusCode).toBe(404);
  });
});
