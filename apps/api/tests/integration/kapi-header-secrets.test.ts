import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;
// A valid 32-byte base64 key so kapi secret encryption is available in-process.
// Set before importing routes — secrets.ts caches the key lazily on first use.
process.env.KAPI_SECRET_KEY =
  process.env.KAPI_SECRET_KEY ?? 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';

import kapiRoutes from '../../src/routes/kapi';

/**
 * Secret request headers: encrypted at rest on the request row, never returned
 * to the client in plaintext, decrypted only on send, and masked in run history
 * even when the header name doesn't match the auth-name patterns.
 */
describe('kapi secret headers', () => {
  let app: FastifyInstance;
  let client: Client;

  // Echo server that records the headers it actually received, so we can prove
  // the decrypted secret went out on the wire.
  let echo: http.Server;
  let echoUrl: string;
  let receivedHeaders: http.IncomingHttpHeaders = {};

  let collectionId: string;
  let folderId: string;

  const SECRET_VALUE = 'super-secret-token-xyz';
  const MASK = '*******';

  beforeAll(async () => {
    app = Fastify();
    app.register(kapiRoutes, { prefix: '/api/kapi' });
    await app.ready();

    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();

    echo = http.createServer((req, res) => {
      receivedHeaders = req.headers;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => echo.listen(0, '127.0.0.1', resolve));
    echoUrl = `http://127.0.0.1:${(echo.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await client.end();
    await app.close();
    await new Promise<void>((resolve) => echo.close(() => resolve()));
  });

  beforeEach(async () => {
    receivedHeaders = {};
    // Scope cleanup to this file's own collection handle so parallel/interleaved
    // kapi test files don't truncate each other's rows (a global TRUNCATE CASCADE
    // would race with sibling suites' inserts). CASCADE via FK removes folders,
    // requests, environments, and runs under it.
    await client.query(`DELETE FROM kapi.collections WHERE handle = 'sec'`);

    const col = await client.query(
      `INSERT INTO kapi.collections (handle, name) VALUES ('sec', 'Sec') RETURNING id`
    );
    collectionId = col.rows[0].id;

    const folder = await client.query(
      `INSERT INTO kapi.folders (collection_id, handle, name, base_url)
       VALUES ($1, 'f', 'F', $2) RETURNING id`,
      [collectionId, echoUrl]
    );
    folderId = folder.rows[0].id;
  });

  async function createRequestWithSecretHeader(): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: `/api/kapi/folders/${folderId}/requests`,
      // Custom header name that does NOT match SECRET_HEADER_PATTERNS, to prove
      // masking keys off the is_secret flag, not just the header name.
      payload: {
        name: 'Ping',
        method: 'GET',
        path: '/ping',
        headers: [
          { key: 'X-My-Token', value: SECRET_VALUE, enabled: true, is_secret: true },
          { key: 'Accept', value: 'application/json', enabled: true },
        ],
      },
    });
    expect(res.statusCode).toBe(201);
    return JSON.parse(res.payload).request.id;
  }

  it('never returns the secret header plaintext on any read path', async () => {
    const requestId = await createRequestWithSecretHeader();

    // 1. create response
    const created = JSON.parse(
      (await app.inject({ method: 'GET', url: `/api/kapi/requests/${requestId}` })).payload
    ).request;
    const secretHdr = created.headers.find((h: any) => h.key === 'X-My-Token');
    expect(secretHdr.is_secret).toBe(true);
    expect(secretHdr.value).toBe('');
    expect(secretHdr.secret_ciphertext).toBeUndefined();
    expect(secretHdr.id).toBeTruthy();

    // 2. list path
    const listed = JSON.parse(
      (await app.inject({ method: 'GET', url: `/api/kapi/folders/${folderId}/requests` })).payload
    ).requests[0];
    const listedSecret = listed.headers.find((h: any) => h.key === 'X-My-Token');
    expect(listedSecret.value).toBe('');
    expect(listedSecret.secret_ciphertext).toBeUndefined();

    // 3. PATCH echo — send the masked entry back untouched
    const patched = JSON.parse(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/kapi/requests/${requestId}`,
          payload: { headers: listed.headers },
        })
      ).payload
    ).request;
    const patchedSecret = patched.headers.find((h: any) => h.key === 'X-My-Token');
    expect(patchedSecret.value).toBe('');
    expect(patchedSecret.secret_ciphertext).toBeUndefined();

    // But the ciphertext IS stored in the DB (not plaintext).
    const raw = await client.query(
      `SELECT headers FROM kapi.requests WHERE id = $1`,
      [requestId]
    );
    const rawSecret = raw.rows[0].headers.find((h: any) => h.key === 'X-My-Token');
    expect(rawSecret.secret_ciphertext).toBeTruthy();
    expect(rawSecret.value).toBeFalsy();
    expect(JSON.stringify(raw.rows[0].headers)).not.toContain(SECRET_VALUE);
  });

  it('sends the decrypted value on the wire but masks it in run history', async () => {
    const requestId = await createRequestWithSecretHeader();

    const runRes = await app.inject({
      method: 'POST',
      url: `/api/kapi/requests/${requestId}/run`,
      payload: {},
    });
    expect(runRes.statusCode).toBe(201);
    const { run } = JSON.parse(runRes.payload);

    // The real secret went out on the wire.
    expect(receivedHeaders['x-my-token']).toBe(SECRET_VALUE);

    // The recorded run masks it (by is_secret flag, though the name doesn't
    // match any auth pattern), and never stores the plaintext.
    const recorded = run.resolved_headers.find((h: any) => h.key === 'X-My-Token');
    expect(recorded.value).toBe(MASK);
    expect(JSON.stringify(run.resolved_headers)).not.toContain(SECRET_VALUE);

    // Non-secret header is stored as-is.
    const accept = run.resolved_headers.find((h: any) => h.key === 'Accept');
    expect(accept.value).toBe('application/json');
  });

  it('preserves the ciphertext across a masked-round-trip update', async () => {
    const requestId = await createRequestWithSecretHeader();

    // Read back (masked) and PATCH with a changed non-secret header, leaving the
    // secret entry masked (empty value, same id).
    const current = JSON.parse(
      (await app.inject({ method: 'GET', url: `/api/kapi/requests/${requestId}` })).payload
    ).request;
    const headers = current.headers.map((h: any) =>
      h.key === 'Accept' ? { ...h, value: 'text/plain' } : h
    );
    await app.inject({
      method: 'PATCH',
      url: `/api/kapi/requests/${requestId}`,
      payload: { headers },
    });

    // Run again — the secret still resolves to the original plaintext.
    await app.inject({
      method: 'POST',
      url: `/api/kapi/requests/${requestId}/run`,
      payload: {},
    });
    expect(receivedHeaders['x-my-token']).toBe(SECRET_VALUE);
    expect(receivedHeaders['accept']).toBe('text/plain');
  });

  it('setting a new secret value re-encrypts (change via delete/replace)', async () => {
    const requestId = await createRequestWithSecretHeader();

    const current = JSON.parse(
      (await app.inject({ method: 'GET', url: `/api/kapi/requests/${requestId}` })).payload
    ).request;
    // Re-type a new plaintext value on the same secret entry.
    const headers = current.headers.map((h: any) =>
      h.key === 'X-My-Token' ? { ...h, value: 'brand-new-secret' } : h
    );
    await app.inject({
      method: 'PATCH',
      url: `/api/kapi/requests/${requestId}`,
      payload: { headers },
    });

    await app.inject({
      method: 'POST',
      url: `/api/kapi/requests/${requestId}/run`,
      payload: {},
    });
    expect(receivedHeaders['x-my-token']).toBe('brand-new-secret');
  });
});
