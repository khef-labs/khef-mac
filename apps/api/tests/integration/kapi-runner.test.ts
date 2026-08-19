import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import kapiRoutes from '../../src/routes/kapi';

/**
 * Covers the four kapi bugs reported by M2:
 *   1. run body preview — full body persisted, retrievable via get_kapi_run
 *   2. get_kapi_run / id-scoped routes 500 on "undefined" uuid → now clean 400
 *   3. test-script khef.log captured and returned on the run record
 *   4. run against a non-active environment via environment_id override
 */
describe('kapi runner', () => {
  let app: FastifyInstance;
  let client: Client;

  // A local echo server stands in for the upstream API so we can assert which
  // host/URL the run actually hit (proves the env override took effect).
  let echo: http.Server;
  let echoUrl: string;
  const echoRequests: Array<{ url: string; method: string }> = [];

  let collectionId: string;
  let folderId: string;
  let requestId: string;
  let activeEnvId: string;
  let overrideEnvId: string;

  beforeAll(async () => {
    app = Fastify();
    app.register(kapiRoutes, { prefix: '/api/kapi' });
    await app.ready();

    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();

    echo = http.createServer((req, res) => {
      echoRequests.push({ url: req.url ?? '', method: req.method ?? '' });
      res.writeHead(200, { 'content-type': 'application/json' });
      // A body larger than the 500-char legacy cap so the preview-truncation
      // fix is observable end to end.
      res.end(JSON.stringify({ ok: true, filler: 'x'.repeat(1200) }));
    });
    await new Promise<void>((resolve) => echo.listen(0, '127.0.0.1', resolve));
    const port = (echo.address() as AddressInfo).port;
    echoUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await client.end();
    await app.close();
    await new Promise<void>((resolve) => echo.close(() => resolve()));
  });

  beforeEach(async () => {
    echoRequests.length = 0;
    // Scope cleanup to this file's own collection handles so sibling kapi test
    // files aren't clobbered by a global TRUNCATE CASCADE (which races with
    // their inserts). CASCADE via FK clears folders/requests/environments/runs.
    await client.query(
      `DELETE FROM kapi.collections WHERE handle IN ('test-col', 'other-col')`
    );

    const col = await client.query(
      `INSERT INTO kapi.collections (handle, name) VALUES ('test-col', 'Test Col') RETURNING id`
    );
    collectionId = col.rows[0].id;

    const folder = await client.query(
      `INSERT INTO kapi.folders (collection_id, handle, name, base_url)
       VALUES ($1, 'test-folder', 'Test Folder', '{{host}}') RETURNING id`,
      [collectionId]
    );
    folderId = folder.rows[0].id;

    // Request hits {{host}}/ping and runs a test script that logs + asserts.
    const reqRow = await client.query(
      `INSERT INTO kapi.requests
         (folder_id, name, method, path, body_type,
          test_script_content, test_script_language)
       VALUES ($1, 'Ping', 'GET', '/ping', 'none', $2, 'javascript')
       RETURNING id`,
      [
        folderId,
        `khef.log("hello from test-script");
         khef.expect(khef.response.status === 200, "status is 200");`,
      ]
    );
    requestId = reqRow.rows[0].id;

    // Active env points host at the echo server. Override env points at a
    // bogus host so a run that mistakenly used the active env would still hit
    // echo — we instead assert the override env's host is used.
    const activeEnv = await client.query(
      `INSERT INTO kapi.environments (collection_id, handle, name, is_active)
       VALUES ($1, 'active-env', 'Active', TRUE) RETURNING id`,
      [collectionId]
    );
    activeEnvId = activeEnv.rows[0].id;
    await client.query(
      `INSERT INTO kapi.env_vars (environment_id, key, value, is_secret)
       VALUES ($1, 'host', $2, FALSE)`,
      [activeEnvId, `${echoUrl}/active`]
    );

    const overrideEnv = await client.query(
      `INSERT INTO kapi.environments (collection_id, handle, name, is_active)
       VALUES ($1, 'override-env', 'Override', FALSE) RETURNING id`,
      [collectionId]
    );
    overrideEnvId = overrideEnv.rows[0].id;
    await client.query(
      `INSERT INTO kapi.env_vars (environment_id, key, value, is_secret)
       VALUES ($1, 'host', $2, FALSE)`,
      [overrideEnvId, `${echoUrl}/override`]
    );
  });

  // --- Issue #2 / #4b: id-scoped routes must 400, not 500, on a non-UUID id ---
  it('returns 400 (not 500) when get run is called with "undefined"', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/kapi/runs/undefined' });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.payload).error).toMatch(/uuid/i);
  });

  it('returns 400 (not 500) when activate env is called with "undefined"', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/kapi/environments/undefined/activate',
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.payload).error).toMatch(/uuid/i);
  });

  // --- Issue #4a: environment_id override runs against a non-active env ---
  it('runs against the override environment without changing the active env', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/kapi/requests/${requestId}/run`,
      payload: { environment_id: overrideEnvId },
    });
    expect(res.statusCode).toBe(201);
    const { run } = JSON.parse(res.payload);

    // The outbound request used the override env's host, not the active one.
    expect(echoRequests).toHaveLength(1);
    expect(echoRequests[0].url).toBe('/override/ping');
    expect(run.resolved_url).toBe(`${echoUrl}/override/ping`);
    expect(run.environment_id).toBe(overrideEnvId);

    // Active env is untouched.
    const envs = await client.query(
      `SELECT id, is_active FROM kapi.environments WHERE collection_id = $1 ORDER BY handle`,
      [collectionId]
    );
    const active = envs.rows.filter((r) => r.is_active);
    expect(active).toHaveLength(1);
    expect(active[0].id).toBe(activeEnvId);
  });

  it('falls back to the active environment when no override is given', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/kapi/requests/${requestId}/run`,
      payload: {},
    });
    expect(res.statusCode).toBe(201);
    expect(echoRequests[0].url).toBe('/active/ping');
    expect(JSON.parse(res.payload).run.environment_id).toBe(activeEnvId);
  });

  it('rejects an environment_id from a different collection', async () => {
    const otherCol = await client.query(
      `INSERT INTO kapi.collections (handle, name) VALUES ('other-col', 'Other') RETURNING id`
    );
    const otherEnv = await client.query(
      `INSERT INTO kapi.environments (collection_id, handle, name, is_active)
       VALUES ($1, 'e', 'E', TRUE) RETURNING id`,
      [otherCol.rows[0].id]
    );
    const res = await app.inject({
      method: 'POST',
      url: `/api/kapi/requests/${requestId}/run`,
      payload: { environment_id: otherEnv.rows[0].id },
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.payload).error).toMatch(/different collection/i);
  });

  // --- Issue #1 + #3: full body persisted; test-script log + results recorded ---
  it('records the full response body and test-script log on the run', async () => {
    const runRes = await app.inject({
      method: 'POST',
      url: `/api/kapi/requests/${requestId}/run`,
      payload: {},
    });
    expect(runRes.statusCode).toBe(201);
    const { run } = JSON.parse(runRes.payload);

    // Full body (>1200 chars) is stored, not truncated at 500.
    expect(run.response_body.length).toBeGreaterThan(1000);
    expect(run.test_script_log).toContain('hello from test-script');
    expect(run.test_results).toEqual([{ name: 'status is 200', pass: true }]);

    // get_kapi_run returns the full untruncated record.
    const getRes = await app.inject({ method: 'GET', url: `/api/kapi/runs/${run.id}` });
    expect(getRes.statusCode).toBe(200);
    const fetched = JSON.parse(getRes.payload).run;
    expect(fetched.response_body).toBe(run.response_body);
    expect(fetched.test_script_log).toContain('hello from test-script');
  });
});
