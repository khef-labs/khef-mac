import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import sessionSearchRoutes from '../../src/routes/session-search';

// The sessions list marker needs a per-row has_summary flag: fetching one
// summary per row is not viable at list size. It is true when the session has a
// short description, or a live snapshot attached to it directly or to an
// identity it belongs to.
//   DIRECT   — live snapshot on the session itself
//   VIA_ID   — snapshot attached to a shared identity
//   TRASHED  — only a trashed snapshot, so it must NOT count
//   NONE     — owns the identity-scoped snapshot (flagged via the direct branch)
const DIRECT = 'f2bb2222-0000-0000-0000-000000000001';
const VIA_ID = 'f2bb2222-0000-0000-0000-000000000002';
const TRASHED = 'f2bb2222-0000-0000-0000-000000000003';
const NONE = 'f2bb2222-0000-0000-0000-000000000004';
//   DESC     — short description only, no snapshot at all
//   BARE     — neither, so it must NOT be flagged
const DESC = 'f2bb2222-0000-0000-0000-000000000005';
const BARE = 'f2bb2222-0000-0000-0000-000000000006';
const ALL_IDS = [DIRECT, VIA_ID, TRASHED, NONE, DESC, BARE];

describe('GET /api/sessions — has_summary', () => {
  let app: FastifyInstance;
  let client: Client;
  let assistantId: string;
  let jobTypeId: number;
  const dbIds: Record<string, string> = {};

  beforeAll(async () => {
    app = Fastify();
    app.register(sessionSearchRoutes, { prefix: '/api/sessions' });
    await app.ready();
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    const a = await client.query<{ id: string }>("SELECT id FROM assistants WHERE handle = 'claude-code'");
    assistantId = a.rows[0].id;
    const jt = await client.query<{ id: number }>("SELECT id FROM kdag.job_types WHERE key = 'session_summary'");
    jobTypeId = jt.rows[0].id;
  });

  afterAll(async () => {
    await client.query('DELETE FROM sessions WHERE id = ANY($1::text[])', [ALL_IDS]);
    await client.end();
    await app.close();
  });

  /** Insert a snapshot for a session, optionally trashed or identity-scoped. */
  async function addSnapshot(
    sessionDbId: string,
    opts: { trashed?: boolean; identityId?: string } = {}
  ): Promise<void> {
    const job = await client.query<{ id: string }>(
      `INSERT INTO kdag.jobs (job_type_id, assistant_id, requested_by) VALUES ($1, $2, 'test') RETURNING id`,
      [jobTypeId, assistantId]
    );
    const run = await client.query<{ id: string }>(
      `INSERT INTO kdag.job_runs (job_id, status, model) VALUES ($1, 'completed', 'test-model') RETURNING id`,
      [job.rows[0].id]
    );
    await client.query(
      `INSERT INTO session_summary_snapshots (session_id, job_run_id, content, identity_id, trashed_at, trashed_reason)
       VALUES ($1, $2, 'summary body', $3, $4, $5)`,
      [
        sessionDbId,
        run.rows[0].id,
        opts.identityId ?? null,
        opts.trashed ? new Date().toISOString() : null,
        opts.trashed ? 'consolidated' : null,
      ]
    );
  }

  beforeEach(async () => {
    await client.query('DELETE FROM sessions WHERE id = ANY($1::text[])', [ALL_IDS]);
    for (const sid of ALL_IDS) {
      const res = await client.query<{ id: string }>(
        `INSERT INTO sessions (id, assistant_id, file_path, summary) VALUES ($1, $2, $3, $4) RETURNING id`,
        [
          sid,
          assistantId,
          `/tmp/has-summary-${sid}.jsonl`,
          sid === DESC ? 'Rebuilt the widget resolver and added coverage' : null,
        ]
      );
      dbIds[sid] = res.rows[0].id;
    }

    await addSnapshot(dbIds[DIRECT]);
    await addSnapshot(dbIds[TRASHED], { trashed: true });

    // VIA_ID owns no snapshot of its own — it inherits one through an identity.
    const identity = await client.query<{ id: string }>(
      `INSERT INTO session_identities (name, normalized_name) VALUES ($1, $2) RETURNING id`,
      [`has-summary-${Date.now()}`, `has-summary-${Date.now()}`]
    );
    const identityId = identity.rows[0].id;
    await client.query(
      `INSERT INTO session_identity_members (identity_id, session_id) VALUES ($1, $2)`,
      [identityId, dbIds[VIA_ID]]
    );
    await addSnapshot(dbIds[NONE], { identityId });
  });

  async function fetchSeeded(queryString = ''): Promise<Map<string, any>> {
    const response = await app.inject({ method: 'GET', url: `/api/sessions?limit=200&${queryString}` });
    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.payload);
    const map = new Map<string, any>();
    for (const s of body.sessions as Array<{ session_id: string }>) {
      if (ALL_IDS.includes(s.id)) map.set(s.id, s);
    }
    return map;
  }

  it('flags a session with its own live snapshot', async () => {
    const rows = await fetchSeeded();
    expect(rows.get(DIRECT)?.has_summary).toBe(true);
    expect(rows.get(DIRECT)?.summary_updated_at).toBeTruthy();
  });

  it('flags a session that inherits a summary through its identity', async () => {
    const rows = await fetchSeeded();
    expect(rows.get(VIA_ID)?.has_summary).toBe(true);
  });

  it('does not flag a session whose only snapshot is trashed', async () => {
    const rows = await fetchSeeded();
    expect(rows.get(TRASHED)?.has_summary).toBe(false);
    expect(rows.get(TRASHED)?.summary_updated_at).toBeNull();
  });

  it('flags the session that owns the identity-scoped snapshot', async () => {
    // NONE is where the identity-scoped snapshot physically lives, so it is
    // flagged by the direct branch while VIA_ID is flagged by the identity one.
    const rows = await fetchSeeded();
    expect(rows.get(NONE)?.has_summary).toBe(true);
  });

  it('flags a session with only a short description and no snapshot', async () => {
    // The description is the far more common case — 288 rows versus 33 with a
    // snapshot at time of writing — so the marker must cover it.
    const rows = await fetchSeeded();
    expect(rows.get(DESC)?.has_summary).toBe(true);
    // summary_updated_at stays snapshot-only, which is what tells the client
    // whether fetching the full summary is worth a request.
    expect(rows.get(DESC)?.summary_updated_at).toBeNull();
  });

  it('does not flag a session with neither a description nor a snapshot', async () => {
    const rows = await fetchSeeded();
    expect(rows.get(BARE)?.has_summary).toBe(false);
    expect(rows.get(BARE)?.summary_updated_at).toBeNull();
  });

  it('has_summary=true narrows the list to flagged sessions only', async () => {
    const rows = await fetchSeeded('has_summary=true');
    expect(rows.has(DIRECT)).toBe(true);
    expect(rows.has(VIA_ID)).toBe(true);
    expect(rows.has(DESC)).toBe(true);
    expect(rows.has(TRASHED)).toBe(false);
    expect(rows.has(BARE)).toBe(false);
    for (const row of rows.values()) expect(row.has_summary).toBe(true);
  });
});
