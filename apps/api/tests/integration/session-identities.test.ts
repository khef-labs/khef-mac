import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import sessionIdentityRoutes from '../../src/routes/session-identities';

const S1 = '019fa000-0000-7000-a000-000000000001';
const S2 = '019fa000-0000-7000-a000-000000000002';
const S3 = '019fa000-0000-7000-a000-000000000003';
const S4 = '019fa000-0000-7000-a000-000000000004';

describe('session identities', () => {
  let app: FastifyInstance;
  let client: Client;
  let assistantId: string;

  beforeAll(async () => {
    app = Fastify();
    app.register(sessionIdentityRoutes, { prefix: '/api/session-identities' });
    await app.ready();

    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    const assistant = await client.query<{ id: string }>(
      `SELECT id FROM assistants WHERE handle = 'codex-cli'`
    );
    assistantId = assistant.rows[0].id;
  });

  afterAll(async () => {
    await cleanupRows();
    await client.end();
    await app.close();
  });

  beforeEach(async () => {
    await cleanupRows();
  });

  async function cleanupRows() {
    await client.query(`DELETE FROM session_identities WHERE normalized_name IN ('hana', 'daveen')`);
    await client.query(`DELETE FROM sessions WHERE id = ANY($1::text[])`, [[S1, S2, S3, S4]]);
  }

  async function insertSession(sessionId: string, nickname: string | null, status: string) {
    const result = await client.query<{ id: string }>(
      `INSERT INTO sessions (id, assistant_id, file_path, nickname, status, last_seen_at, first_seen_at)
       VALUES ($1, $2, $3, $4, $5, NOW(), NOW())
       RETURNING id`,
      [sessionId, assistantId, `/tmp/${sessionId}.jsonl`, nickname, status]
    );
    return result.rows[0].id;
  }

  async function insertSummaryAndCompaction(sessionDbId: string) {
    const jobType = await client.query<{ id: number }>(
      `SELECT id FROM kdag.job_types WHERE key = 'session_summary'`
    );
    const job = await client.query<{ id: string }>(
      `INSERT INTO kdag.jobs (job_type_id, assistant_id, requested_by)
       VALUES ($1, $2, 'test') RETURNING id`,
      [jobType.rows[0].id, assistantId]
    );
    const run = await client.query<{ id: string }>(
      `INSERT INTO kdag.job_runs (job_id, status)
       VALUES ($1, 'completed') RETURNING id`,
      [job.rows[0].id]
    );
    await client.query(
      `INSERT INTO session_summary_snapshots (session_id, job_run_id, content, chunk_count)
       VALUES ($1, $2, 'legacy hana summary', 7)`,
      [sessionDbId, run.rows[0].id]
    );
    await client.query(
      `INSERT INTO session_compactions (session_id, chunk_index, kind, content)
       VALUES ($1, 4, 'context_compaction', 'legacy hana compaction')`,
      [sessionDbId]
    );
  }

  it('resolves exact legacy nicknames and only the current holder after transfer', async () => {
    const resolve = async (name: string, assistant = 'codex-cli') =>
      (await app.inject(`/api/session-identities/resolve/for-resume?nickname=${name}&assistant=${assistant}`)).json().session_id;
    await insertSession(S1, 'hana', 'inactive');
    expect(await resolve('han')).toBeNull();
    expect(await resolve('HANA')).toBe(S1);
    await insertSession(S2, null, 'active');
    const assumed = await app.inject({ method: 'POST', url: '/api/session-identities/hana/assume', payload: { session_id: S2 } });
    expect(assumed.statusCode).toBe(200);
    await client.query('UPDATE sessions SET updated_at = NOW() WHERE id = $1', [S1]);
    expect(await resolve('hana')).toBe(S2);
    expect(await resolve('hana', 'claude-code')).toBeNull();
  });

  it('assumes an inactive legacy nickname holder into a new identity', async () => {
    const s1DbId = await insertSession(S1, 'hana', 'inactive');
    const s2DbId = await insertSession(S2, null, 'active');
    await insertSummaryAndCompaction(s1DbId);

    const response = await app.inject({
      method: 'POST',
      url: '/api/session-identities/hana/assume',
      payload: { session_id: S2 },
    });

    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.payload);
    expect(body.identity.normalized_name).toBe('hana');
    expect(body.identity.current_session_id).toBe(s2DbId);
    expect(body.previous_holder.session_id).toBe(s1DbId);
    expect(body.current_holder.session_id).toBe(s2DbId);
    expect(body.members.map((m: any) => m.session_id).sort()).toEqual([s1DbId, s2DbId].sort());
    expect(body.artifact_counts).toEqual({ summaries: 1, compactions: 1 });

    const sessions = await client.query<{ session_id: string; nickname: string | null }>(
      `SELECT id AS session_id, nickname FROM sessions WHERE id = ANY($1::text[]) ORDER BY id`,
      [[S1, S2]]
    );
    expect(sessions.rows).toEqual([
      { session_id: S1, nickname: 'hana~1' },
      { session_id: S2, nickname: 'hana' },
    ]);
  });

  it('requires confirmation before taking over from an active previous holder', async () => {
    await insertSession(S1, 'hana', 'active');
    await insertSession(S2, null, 'active');

    const blocked = await app.inject({
      method: 'POST',
      url: '/api/session-identities/hana/assume',
      payload: { session_id: S2 },
    });

    expect(blocked.statusCode).toBe(409);
    expect(JSON.parse(blocked.payload).code).toBe('active_previous_holder');

    const confirmed = await app.inject({
      method: 'POST',
      url: '/api/session-identities/hana/assume',
      payload: { session_id: S2, confirm_active_previous: true },
    });

    expect(confirmed.statusCode).toBe(200);
    const body = JSON.parse(confirmed.payload);
    expect(body.identity.normalized_name).toBe('hana');
    expect(body.current_holder.session_id).toBe(S2);
    expect(body.previous_holder.session_id).toBe(S1);
  });

  it('can resolve an identity by member physical session id', async () => {
    await insertSession(S2, null, 'active');
    await app.inject({
      method: 'POST',
      url: '/api/session-identities/daveen/assume',
      payload: { session_id: S2 },
    });

    const response = await app.inject({
      method: 'GET',
      url: `/api/session-identities/by-session/${S2}`,
    });

    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.payload);
    expect(body.identity.normalized_name).toBe('daveen');
    expect(body.current_holder.session_id).toBe(S2);
  });

  it('treats repeated assume by the current holder as an idempotent no-op', async () => {
    const s2DbId = await insertSession(S2, null, 'active');

    const first = await app.inject({
      method: 'POST',
      url: '/api/session-identities/hana/assume',
      payload: { session_id: S2 },
    });
    expect(first.statusCode).toBe(200);

    // An older handoff may leave the physical session's nickname stale.
    await client.query(`UPDATE sessions SET nickname = 'original' WHERE id = $1`, [S2]);

    const second = await app.inject({
      method: 'POST',
      url: '/api/session-identities/hana/assume',
      payload: { session_id: S2 },
    });
    expect(second.statusCode).toBe(200);
    const body = JSON.parse(second.payload);
    expect(body.previous_holder).toBeNull();
    expect(body.current_holder.session_id).toBe(s2DbId);
    expect(body.members).toHaveLength(1);
    const nickname = await client.query<{ nickname: string }>(
      `SELECT nickname FROM sessions WHERE id = $1`, [S2]
    );
    expect(nickname.rows[0].nickname).toBe('hana');

    const events = await client.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
         FROM session_identity_events sie
         JOIN session_identities si ON si.id = sie.identity_id
        WHERE si.normalized_name = 'hana'`
    );
    expect(events.rows[0].count).toBe('1');
  });

  it('increments historical nickname suffixes across multiple successions', async () => {
    await insertSession(S1, 'hana', 'inactive');
    await insertSession(S2, null, 'active');
    await insertSession(S4, null, 'active');

    const first = await app.inject({
      method: 'POST',
      url: '/api/session-identities/hana/assume',
      payload: { session_id: S2 },
    });
    expect(first.statusCode).toBe(200);

    await client.query(`UPDATE sessions SET status = 'inactive' WHERE id = $1`, [S2]);

    const second = await app.inject({
      method: 'POST',
      url: '/api/session-identities/hana/assume',
      payload: { session_id: S4 },
    });
    expect(second.statusCode).toBe(200);

    const sessions = await client.query<{ session_id: string; nickname: string | null }>(
      `SELECT id AS session_id, nickname
         FROM sessions
        WHERE id = ANY($1::text[])
        ORDER BY id`,
      [[S1, S2, S4]]
    );
    expect(sessions.rows).toEqual([
      { session_id: S1, nickname: 'hana~1' },
      { session_id: S2, nickname: 'hana~2' },
      { session_id: S4, nickname: 'hana' },
    ]);
  });

  it('requires session_id instead of falling back to API process environment', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/session-identities/hana/assume',
      payload: {},
    });

    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.payload).error).toBe('session_id is required');
  });

  it('rejects reserved and parser-hostile identity names', async () => {
    await insertSession(S3, null, 'active');

    const reserved = await app.inject({
      method: 'POST',
      url: '/api/session-identities/me/assume',
      payload: { session_id: S3 },
    });
    expect(reserved.statusCode).toBe(400);

    const invalid = await app.inject({
      method: 'POST',
      url: '/api/session-identities/not%20valid/assume',
      payload: { session_id: S3 },
    });
    expect(invalid.statusCode).toBe(400);
  });
});
