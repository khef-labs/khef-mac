import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { readFileSync } from 'fs';
import { join } from 'path';
import { TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import sessionSearchRoutes from '../../src/routes/session-search';
import sessionTeamRoutes from '../../src/routes/session-teams';
import kdagJobRoutes from '../../src/routes/kdag-jobs';
import backupRoutes from '../../src/routes/backups';

// Guards the two contract promises of the session id-domain consolidation that the rest of
// the suite does not cover:
//
//   1. Responses still carry an `id` field. Phase 1 moved its VALUE to the file UUID but
//      kept the NAME, because the UI and MCP tools read `.id`. The whole suite passed once
//      while `id` was silently `undefined` — nothing asserted it — so it is asserted here.
//
//   2. The grace window is CLOSED. session_id_migration_map is dropped and the redirect
//      preHandler removed, so a pre-consolidation sessions.id now 404s like any unknown
//      id. Asserted so a reintroduced fallback cannot silently reopen the window.
const FILE_UUID = 'c0117ac7-0000-0000-0000-000000000001';
const LEGACY_DB_ID = 'c0117ac7-1111-2222-3333-444444444444';
const ABSENT_ID = '99999999-0000-0000-0000-000000000000';
// Subagent transcripts are named `agent-<hex>`, not a UUID. Any uuid-shaped
// validation on a session id — a route schema, a ::uuid cast, a client-side
// regex — breaks these rows, so the contract is asserted with a real one.
const AGENT_ID = 'agent-c0117ac70000001';

describe('session id contract (consolidation)', () => {
  let app: FastifyInstance;
  let client: Client;
  let assistantId: string;

  beforeAll(async () => {
    app = Fastify();
    app.register(sessionSearchRoutes, { prefix: '/api/sessions' });
    app.register(sessionTeamRoutes, { prefix: '/api/session-teams' });
    app.register(kdagJobRoutes, { prefix: '/api/kdag' });
    app.register(backupRoutes, { prefix: '/api/backups' });
    await app.ready();
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    const a = await client.query<{ id: string }>(
      `SELECT id FROM assistants WHERE handle = 'claude-code' LIMIT 1`
    );
    assistantId = a.rows[0].id;
  });

  afterAll(async () => {
    await client.query(`DELETE FROM sessions WHERE id = ANY($1::text[])`, [[FILE_UUID, AGENT_ID]]);
    await client.end();
    await app.close();
  });

  beforeEach(async () => {
    await client.query(`DELETE FROM sessions WHERE id = ANY($1::text[])`, [[FILE_UUID, AGENT_ID]]);
    await client.query(
      `INSERT INTO sessions (id, assistant_id, file_path, project_dir, status, started_at, nickname)
       VALUES ($1, $2, $3, '-contract-test', 'inactive', NOW(), 'contract')`,
      [FILE_UUID, assistantId, `/tmp/contract/${FILE_UUID}.jsonl`]
    );
    await client.query(
      `INSERT INTO sessions (id, assistant_id, file_path, project_dir, status, started_at, nickname)
       VALUES ($1, $2, $3, '-contract-test', 'inactive', NOW(), 'contract-agent')`,
      [AGENT_ID, assistantId, `/tmp/contract/${AGENT_ID}.jsonl`]
    );
  });

  it('list responses carry an id field holding the canonical file UUID', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/sessions?limit=50' });
    expect(res.statusCode).toBe(200);

    const body = JSON.parse(res.payload);
    const row = body.sessions.find((s: { id: string }) => s.id === FILE_UUID);
    expect(row).toBeDefined();

    // The regression this file exists for: `id` present, defined, and equal to the file UUID.
    expect(row.id).toBeDefined();
    expect(row.id).toBe(FILE_UUID);
    // `id` is the only name now — the same-value `session_id` twin is retired.
    expect(row).not.toHaveProperty('session_id');
  });

  it('detail responses carry an id field holding the canonical file UUID', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/sessions/${FILE_UUID}` });
    expect(res.statusCode).toBe(200);

    const body = JSON.parse(res.payload);
    expect(body.session.id).toBeDefined();
    expect(body.session.id).toBe(FILE_UUID);
  });

  it('metadata update responses preserve id with the canonical file UUID', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/sessions/${FILE_UUID}`,
      payload: { name: 'updated contract name' },
    });
    expect(res.statusCode).toBe(200);

    const body = JSON.parse(res.payload);
    expect(body.session.id).toBeDefined();
    expect(body.session.id).toBe(FILE_UUID);
    expect(body.session.name).toBe('updated contract name');
  });

  // The grace window is closed: session_id_migration_map is dropped and the redirect
  // preHandler is gone, so a pre-consolidation DB uuid is now just an unknown id.
  // Asserted rather than assumed — a resurrected fallback would silently reopen it.
  it('404s a pre-consolidation DB uuid now that the grace window is closed', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/sessions/${LEGACY_DB_ID}` });
    expect(res.statusCode).toBe(404);
  });

  it('has no session_id_migration_map table left to translate through', async () => {
    const { rows } = await client.query<{ present: boolean }>(
      `SELECT to_regclass('public.session_id_migration_map') IS NOT NULL AS present`
    );
    expect(rows[0].present).toBe(false);
  });

  it('still 404s for an id in neither the sessions table nor the map', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/sessions/${ABSENT_ID}` });
    expect(res.statusCode).toBe(404);
  });
  // The legacy-alias retirement removed four redundant names that had come to carry the same
  // value as their canonical twin: session_db_id, source_session_db_id, db_id, and the
  // notification meta's session_db_id. Asserting the canonical field is populated would NOT
  // catch a regression that re-adds the deprecated one, so absence is asserted directly.
  it('list responses do not carry retired alias fields', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/sessions?limit=50' });
    expect(res.statusCode).toBe(200);

    const body = JSON.parse(res.payload);
    const row = body.sessions.find((s: { id: string }) => s.id === FILE_UUID);
    expect(row).toBeDefined();

    expect(row).not.toHaveProperty('session_db_id');
    expect(row).not.toHaveProperty('db_id');
    expect(row).not.toHaveProperty('source_session_db_id');
    expect(row).not.toHaveProperty('session_id');
    // ...and the canonical field still carries a real value, not merely an absent twin.
    expect(row.id).toBe(FILE_UUID);
  });

  it('detail responses do not carry retired alias fields', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/sessions/${FILE_UUID}` });
    expect(res.statusCode).toBe(200);

    const s = JSON.parse(res.payload).session;
    expect(s).not.toHaveProperty('session_db_id');
    expect(s).not.toHaveProperty('db_id');
    expect(s).not.toHaveProperty('session_id');
    expect(s.id).toBe(FILE_UUID);
  });

  it('identity members on the compactions payload carry session_id with a real value', async () => {
    // GET /:id/compactions is the route that actually serializes the identity scope; the
    // session detail route does not, so an earlier version of this test asserted against a
    // body that never contained members.
    const identity = await client.query<{ id: string }>(
      `INSERT INTO session_identities (name, normalized_name, current_session_id)
       VALUES ('contractid', 'contractid', $1) RETURNING id`,
      [FILE_UUID]
    );
    await client.query(
      `INSERT INTO session_identity_members (identity_id, session_id) VALUES ($1, $2)`,
      [identity.rows[0].id, FILE_UUID]
    );
    try {
      const res = await app.inject({ method: 'GET', url: `/api/sessions/${FILE_UUID}/compactions` });
      expect(res.statusCode).toBe(200);

      const body = JSON.parse(res.payload);
      // Absence alone would also pass if identity serialization disappeared entirely, so the
      // member is located and its canonical value asserted first.
      const members = body.identity?.members;
      expect(Array.isArray(members)).toBe(true);
      const member = members.find((m: { session_id: string }) => m.session_id === FILE_UUID);
      expect(member).toBeDefined();
      expect(member.session_id).toBe(FILE_UUID);
      expect(member).not.toHaveProperty('session_db_id');
    } finally {
      await client.query(`DELETE FROM session_identities WHERE id = $1`, [identity.rows[0].id]);
    }
  });

  it('the session_search_details view exposes one identifier', async () => {
    const cols = await client.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'session_search_details'`
    );
    const names = cols.rows.map((c) => c.column_name);
    expect(names).not.toContain('db_id');
    expect(names).toContain('session_id');

    // ...and it still resolves rows, so the column was dropped rather than the view broken.
    const row = await client.query<{ session_id: string }>(
      `SELECT session_id FROM public.session_search_details WHERE session_id = $1`, [FILE_UUID]
    );
    expect(row.rows[0]?.session_id).toBe(FILE_UUID);
  });

  it('team member payloads carry session_id only', async () => {
    const team = await client.query<{ id: string }>(
      `INSERT INTO session_teams (name) VALUES ('contract-team') RETURNING id`
    );
    await client.query(
      `INSERT INTO session_team_members (team_id, session_id) VALUES ($1, $2)`,
      [team.rows[0].id, FILE_UUID]
    );
    try {
      const res = await app.inject({ method: 'GET', url: `/api/session-teams/${team.rows[0].id}` });
      // No status guard: a 404 here would silently skip the assertion, which is exactly the
      // vacuous-pass this suite exists to prevent.
      expect(res.statusCode).toBe(200);
      expect(res.payload).not.toContain('"db_id"');
      expect(res.payload).not.toContain('session_db_id');
      expect(res.payload).toContain(FILE_UUID);
    } finally {
      await client.query(`DELETE FROM session_teams WHERE id = $1`, [team.rows[0].id]);
    }
  });

  // The four boundaries the retirement actually reshaped but that no test exercised: the
  // kdag job payload, the summary/compaction source fields, notification meta, and the
  // enriched search/backup rows. Each asserts the canonical value AND the twin's absence --
  // a populated canonical field alone would not catch a regression that re-adds the twin.
  it('kdag job detail returns session_id and no twins', async () => {
    // A source-shape assertion codified a BROKEN expression here once: the outer projection
    // read sess.id while the lateral exposed session_id, so every call 500'd and the test
    // still passed. Only executing the route catches that, so this one executes it.
    const jt = await client.query<{ id: string }>(
      `SELECT id FROM kdag.job_types WHERE key = 'session_summary' LIMIT 1`
    );
    const a = await client.query<{ id: string }>(
      `SELECT id FROM assistants WHERE handle = 'claude-code' LIMIT 1`
    );
    const job = await client.query<{ id: string }>(
      `INSERT INTO kdag.jobs (job_type_id, assistant_id) VALUES ($1, $2) RETURNING id`,
      [jt.rows[0].id, a.rows[0].id]
    );
    const inputType = await client.query<{ id: string }>(
      `SELECT id FROM kdag.input_types WHERE key = 'transcript' LIMIT 1`
    );
    await client.query(
      `INSERT INTO kdag.job_inputs (job_id, input_type_id, ref_type, ref_id, content)
       VALUES ($1, $2, 'session', $3, 'transcript body')`,
      [job.rows[0].id, inputType.rows[0].id, FILE_UUID]
    );
    try {
      const res = await app.inject({ method: 'GET', url: `/api/kdag/job/${job.rows[0].id}` });
      expect(res.statusCode).toBe(200);

      const body = JSON.parse(res.payload);
      // The canonical field resolves to the linked session...
      expect(body.job.session_id).toBe(FILE_UUID);
      expect(body.job.session_nickname).toBe('contract');
      // ...and neither retired twin came back.
      expect(body.job).not.toHaveProperty('session_db_id');
      expect(body.job).not.toHaveProperty('session_file_uuid');

      const listRes = await app.inject({ method: 'GET', url: '/api/kdag/jobs?job_type=session_summary&limit=50' });
      expect(listRes.statusCode).toBe(200);
      const listedJob = JSON.parse(listRes.payload).jobs.find((item: { id: string }) => item.id === job.rows[0].id);
      expect(listedJob.session_name).toBeNull();
      expect(listedJob.session_nickname).toBe('contract');

      await client.query(`UPDATE sessions SET name = 'Contract session' WHERE id = $1`, [FILE_UUID]);
      const namedListRes = await app.inject({ method: 'GET', url: '/api/kdag/jobs?job_type=session_summary&limit=50' });
      expect(namedListRes.statusCode).toBe(200);
      const namedJob = JSON.parse(namedListRes.payload).jobs.find((item: { id: string }) => item.id === job.rows[0].id);
      expect(namedJob.session_name).toBe('Contract session');
    } finally {
      await client.query(`DELETE FROM kdag.jobs WHERE id = $1`, [job.rows[0].id]);
    }
  });

  it('the summary projection names the source session once', async () => {
    // A 404 body contains neither string, so asserting absence against a live response with
    // an [200, 404] guard passes whether or not the twin was re-added -- verified by
    // sabotage. Assert the projections directly; they are what regressed.
    const src = readFileSync(join(__dirname, '../../src/routes/session-search.ts'), 'utf-8');
    expect(src).toContain('AS source_session_id');
    expect(src).not.toContain('source_session_db_id');
    expect(src).not.toContain('source_session_file_uuid');

    const jr = readFileSync(
      join(__dirname, '../../src/services/task-runner/job-request.ts'), 'utf-8'
    );
    expect(jr).not.toContain('source_session_db_id');
    expect(jr).not.toContain('source_session_file_uuid');
  });

  it('compaction responses carry source_session_id with a real value', async () => {
    // Seeded deliberately: an empty array contains neither twin string, so the absence
    // checks below would pass vacuously against a session with no compactions.
    await client.query(
      `INSERT INTO session_chunks (session_id, chunk_index, content)
       VALUES ($1, 0, 'compaction body') ON CONFLICT DO NOTHING`,
      [FILE_UUID]
    );
    await client.query(
      `INSERT INTO session_compactions (session_id, chunk_index, kind, content, source_session_id)
       VALUES ($1, 0, 'compact', 'body', $1) ON CONFLICT DO NOTHING`,
      [FILE_UUID]
    );
    try {
      const res = await app.inject({ method: 'GET', url: `/api/sessions/${FILE_UUID}/compactions` });
      expect(res.statusCode).toBe(200);

      const body = JSON.parse(res.payload);
      const rows = body.compactions ?? body;
      expect(Array.isArray(rows) ? rows.length : 0).toBeGreaterThan(0);

      const row = rows[0];
      expect(row.source_session_id).toBe(FILE_UUID);
      expect(row).not.toHaveProperty('source_session_db_id');
      expect(row).not.toHaveProperty('source_session_file_uuid');
    } finally {
      await client.query(`DELETE FROM session_compactions WHERE session_id = $1`, [FILE_UUID]);
      await client.query(`DELETE FROM session_chunks WHERE session_id = $1`, [FILE_UUID]);
    }
  });

  it('backup and enriched-search rows name the session once', async () => {
    // Same reason as the summary case: a non-200 body proves nothing, and the status guard
    // made this unreachable. Assert the source shapes that actually changed.
    const backups = readFileSync(join(__dirname, '../../src/routes/backups.ts'), 'utf-8');
    expect(backups).toContain('session_id:');
    expect(backups).not.toContain('session_db_id');

    const embeddings = readFileSync(
      join(__dirname, '../../src/services/session-embeddings.ts'), 'utf-8'
    );
    // The enrichment attaches nickname only now; db_id survives solely in the comment
    // explaining what it used to do.
    expect(embeddings).not.toContain('db_id:');
    expect(embeddings).not.toContain('AS db_id');
  });

  // Phase 4 requirement: no UUID-shape assumptions anywhere on a session id.
  // Subagent transcripts are `agent-<hex>`, so a route that validates the id as
  // a uuid, or casts it to ::uuid, fails at plan time for every row rather than
  // just the odd-shaped ones. Asserted on the detail route AND a subroute so a
  // schema added to only one of them is caught.
  it('serves a non-UUID (agent-shaped) session id on detail and subroutes', async () => {
    const detail = await app.inject({ method: 'GET', url: `/api/sessions/${AGENT_ID}` });
    expect(detail.statusCode).toBe(200);
    const session = JSON.parse(detail.payload).session;
    expect(session.id).toBe(AGENT_ID);
    expect(session).not.toHaveProperty('session_id');

    const compactions = await app.inject({
      method: 'GET',
      url: `/api/sessions/${AGENT_ID}/compactions`,
    });
    expect(compactions.statusCode).toBe(200);
  });

  // The list endpoint must surface agent-shaped rows too: a uuid cast in the
  // filter or ordering path would drop them silently rather than error.
  it('lists a non-UUID session id without dropping or erroring on it', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/sessions?session_id=${AGENT_ID}`,
    });
    expect(res.statusCode).toBe(200);
    const ids = JSON.parse(res.payload).sessions.map((s: { id: string }) => s.id);
    expect(ids).toContain(AGENT_ID);
  });
});
