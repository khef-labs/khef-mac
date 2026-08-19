import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.KAPI_SECRET_KEY =
  process.env.KAPI_SECRET_KEY ?? 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';

import kapiRoutes from '../../src/routes/kapi';

/**
 * Post-request scripts: run after the response, before the test script.
 * Covers the headline use case — extracting a response value into an env var
 * automatically — plus ordering (test script sees the post script's write),
 * error isolation, run-record capture, and CRUD round-trip of the new columns.
 */
describe('kapi post-request scripts', () => {
  let app: FastifyInstance;
  let client: Client;

  // Local echo server. Responds with a login-shaped JSON body and records
  // request headers so a follow-up request can prove {{var}} interpolation
  // picked up the env var the post script wrote.
  let echo: http.Server;
  let echoUrl: string;
  const echoRequests: Array<{
    url: string;
    headers: http.IncomingHttpHeaders;
  }> = [];

  let collectionId: string;
  let folderId: string;
  let envId: string;

  beforeAll(async () => {
    app = Fastify();
    app.register(kapiRoutes, { prefix: '/api/kapi' });
    await app.ready();

    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();

    echo = http.createServer((req, res) => {
      echoRequests.push({ url: req.url ?? '', headers: req.headers });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'tok-abc-123', expires_in: 300 }));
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
    // Scoped cleanup — this file owns only its own collection handle.
    await client.query(
      `DELETE FROM kapi.collections WHERE handle = 'post-script-col'`
    );

    const col = await client.query(
      `INSERT INTO kapi.collections (handle, name) VALUES ('post-script-col', 'Post Script Col') RETURNING id`
    );
    collectionId = col.rows[0].id;

    const folder = await client.query(
      `INSERT INTO kapi.folders (collection_id, handle, name, base_url)
       VALUES ($1, 'ps-folder', 'PS Folder', $2) RETURNING id`,
      [collectionId, echoUrl]
    );
    folderId = folder.rows[0].id;

    const env = await client.query(
      `INSERT INTO kapi.environments (collection_id, handle, name, is_active)
       VALUES ($1, 'ps-env', 'PS Env', TRUE) RETURNING id`,
      [collectionId]
    );
    envId = env.rows[0].id;
  });

  const createLoginRequest = async (extra: Record<string, unknown> = {}) => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/kapi/folders/${folderId}/requests`,
      payload: {
        name: 'Login',
        method: 'POST',
        path: '/auth/login',
        body_type: 'raw',
        body_content: '{}',
        post_script_content:
          'khef.log("post ran");\n' +
          'env.access_token = JSON.parse(khef.response.body).access_token;',
        ...extra,
      },
    });
    expect(res.statusCode).toBe(201);
    return JSON.parse(res.payload).request;
  };

  it('persists a response value to the active env and records it on the run', async () => {
    const req = await createLoginRequest();
    expect(req.post_script_content).toContain('access_token');
    expect(req.post_script_language).toBe('javascript');

    const runRes = await app.inject({
      method: 'POST',
      url: `/api/kapi/requests/${req.id}/run`,
      payload: {},
    });
    expect(runRes.statusCode).toBe(201);
    const { run } = JSON.parse(runRes.payload);

    expect(run.response_status).toBe(200);
    expect(run.post_script_log).toContain('post ran');
    expect(run.post_script_error).toBeNull();
    expect(run.post_script_env_writes).toEqual({ access_token: 'tok-abc-123' });

    // The write landed in the active environment.
    const vars = await client.query(
      `SELECT key, value FROM kapi.env_vars WHERE environment_id = $1`,
      [envId]
    );
    expect(vars.rows).toEqual([{ key: 'access_token', value: 'tok-abc-123' }]);
  });

  it('extracted env var interpolates into a subsequent request', async () => {
    const login = await createLoginRequest();
    await app.inject({
      method: 'POST',
      url: `/api/kapi/requests/${login.id}/run`,
      payload: {},
    });

    const meRes = await app.inject({
      method: 'POST',
      url: `/api/kapi/folders/${folderId}/requests`,
      payload: {
        name: 'Me',
        method: 'GET',
        path: '/me',
        headers: [
          { key: 'X-Token', value: '{{access_token}}', enabled: true },
        ],
      },
    });
    const me = JSON.parse(meRes.payload).request;

    const runRes = await app.inject({
      method: 'POST',
      url: `/api/kapi/requests/${me.id}/run`,
      payload: {},
    });
    expect(runRes.statusCode).toBe(201);

    const meHit = echoRequests.find((r) => r.url === '/me');
    expect(meHit?.headers['x-token']).toBe('tok-abc-123');
  });

  it('runs post before test — the test script sees the post write', async () => {
    const req = await createLoginRequest({
      test_script_content:
        'khef.expect(getEnv("access_token") === "tok-abc-123", "post write visible");',
    });

    const runRes = await app.inject({
      method: 'POST',
      url: `/api/kapi/requests/${req.id}/run`,
      payload: {},
    });
    const { run } = JSON.parse(runRes.payload);
    expect(run.test_results).toEqual([
      { name: 'post write visible', pass: true },
    ]);
  });

  it('preserves is_secret when a post script overwrites an existing secret var', async () => {
    // Seed access_token as a secret via the API so it is stored encrypted.
    const seed = await app.inject({
      method: 'POST',
      url: `/api/kapi/environments/${envId}/vars`,
      payload: { key: 'access_token', value: 'old-secret', is_secret: true },
    });
    expect(seed.statusCode).toBe(201);

    const req = await createLoginRequest();
    const runRes = await app.inject({
      method: 'POST',
      url: `/api/kapi/requests/${req.id}/run`,
      payload: {},
    });
    expect(runRes.statusCode).toBe(201);
    const { run } = JSON.parse(runRes.payload);
    expect(run.post_script_env_writes).toEqual({ access_token: 'tok-abc-123' });

    // Still a secret: flag intact, plaintext column empty, ciphertext refreshed.
    const row = await client.query(
      `SELECT value, secret_ciphertext, is_secret
         FROM kapi.env_vars WHERE environment_id = $1 AND key = 'access_token'`,
      [envId]
    );
    expect(row.rows).toHaveLength(1);
    expect(row.rows[0].is_secret).toBe(true);
    expect(row.rows[0].value).toBeNull();
    expect(row.rows[0].secret_ciphertext).not.toBeNull();

    // Listing redacts it rather than leaking the new value.
    const listRes = await app.inject({
      method: 'GET',
      url: `/api/kapi/environments/${envId}/vars`,
    });
    const listed = JSON.parse(listRes.payload).vars.find(
      (v: { key: string }) => v.key === 'access_token'
    );
    expect(listed.is_secret).toBe(true);
    expect(listed.value).not.toBe('tok-abc-123');

    // The updated secret still resolves for interpolation on the next run.
    const probe = await app.inject({
      method: 'POST',
      url: `/api/kapi/folders/${folderId}/requests`,
      payload: {
        name: 'Probe',
        method: 'GET',
        path: '/probe',
        headers: [
          { key: 'X-Token', value: 'Bearer {{access_token}}', enabled: true },
        ],
      },
    });
    const probeId = JSON.parse(probe.payload).request.id;
    const probeRun = await app.inject({
      method: 'POST',
      url: `/api/kapi/requests/${probeId}/run`,
      payload: {},
    });
    expect(probeRun.statusCode).toBe(201);
    const probeReq = echoRequests.find((r) => r.url === '/probe');
    expect(probeReq?.headers['x-token']).toBe('Bearer tok-abc-123');
  });

  it('creates a brand-new script-written var as plaintext', async () => {
    const req = await createLoginRequest();
    await app.inject({
      method: 'POST',
      url: `/api/kapi/requests/${req.id}/run`,
      payload: {},
    });

    const row = await client.query(
      `SELECT value, secret_ciphertext, is_secret
         FROM kapi.env_vars WHERE environment_id = $1 AND key = 'access_token'`,
      [envId]
    );
    expect(row.rows[0].is_secret).toBe(false);
    expect(row.rows[0].value).toBe('tok-abc-123');
    expect(row.rows[0].secret_ciphertext).toBeNull();
  });

  it('records a post-script error without failing the run or blocking tests', async () => {
    const req = await createLoginRequest({
      post_script_content: 'JSON.parse("{nope");',
      test_script_content: 'khef.expect(khef.response.status === 200, "ok");',
    });

    const runRes = await app.inject({
      method: 'POST',
      url: `/api/kapi/requests/${req.id}/run`,
      payload: {},
    });
    expect(runRes.statusCode).toBe(201);
    const { run } = JSON.parse(runRes.payload);

    expect(run.response_status).toBe(200);
    expect(run.error).toBeNull();
    expect(run.post_script_error).toMatch(/JSON/i);
    // Error before any write — empty object, matching pre/test slot behavior.
    expect(run.post_script_env_writes).toEqual({});
    expect(run.test_results).toEqual([{ name: 'ok', pass: true }]);
  });

  it('round-trips post_script_content through PATCH and rejects a bad language', async () => {
    const req = await createLoginRequest();

    const patch = await app.inject({
      method: 'PATCH',
      url: `/api/kapi/requests/${req.id}`,
      payload: { post_script_content: 'khef.log("v2");' },
    });
    expect(patch.statusCode).toBe(200);
    expect(JSON.parse(patch.payload).request.post_script_content).toBe(
      'khef.log("v2");'
    );

    const bad = await app.inject({
      method: 'PATCH',
      url: `/api/kapi/requests/${req.id}`,
      payload: { post_script_language: 'python' },
    });
    expect(bad.statusCode).toBe(400);
    expect(JSON.parse(bad.payload).error).toMatch(/post_script_language/);
  });
});
