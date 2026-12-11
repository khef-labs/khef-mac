import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import sessionSearchRoutes from '../../src/routes/session-search';

// ── Fixture builders ────────────────────────────────────────────────

const JIRA_ACCOUNT_ID = '712020:00000000-0000-7000-8000-0ba17b845b67';

function userLine(content: string, ts = '2026-01-15T10:00:00Z', uuid = 'u-1') {
  return JSON.stringify({
    type: 'user',
    message: { role: 'user', content },
    uuid,
    timestamp: ts,
  });
}

function assistantTextLine(text: string, ts = '2026-01-15T10:01:00Z', uuid = 'a-1') {
  return JSON.stringify({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'text', text }] },
    uuid,
    timestamp: ts,
  });
}

function toolUseLine(toolName: string, input: Record<string, unknown>, ts = '2026-01-15T10:02:00Z') {
  return JSON.stringify({
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [
        { type: 'tool_use', id: 'tu-1', name: toolName, input },
      ],
    },
    uuid: 'a-tool',
    timestamp: ts,
  });
}

function toolResultLine(content: string, ts = '2026-01-15T10:02:30Z') {
  return JSON.stringify({
    type: 'user',
    message: {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'tu-1', content },
      ],
    },
    uuid: 'u-tool-result',
    timestamp: ts,
  });
}

// ── Test setup ──────────────────────────────────────────────────────

let app: FastifyInstance;
let client: Client;
let tmpDir: string;
let sessionFilePath: string;
const SESSION_UUID = '00000000-0000-7000-8000-c97a7fa129c6';
const SECOND_SESSION_UUID = '00000000-0000-7000-8000-19dc3d159bff';

beforeAll(async () => {
  app = Fastify();
  app.register(sessionSearchRoutes, { prefix: '/api/sessions' });
  await app.ready();

  client = new Client({ connectionString: TEST_DATABASE_URL });
  await client.connect();
});

afterAll(async () => {
  if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
  await client.end();
  await app.close();
});

beforeEach(async () => {
  await client.query('TRUNCATE sessions CASCADE');

  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-grep-test-'));
  sessionFilePath = path.join(tmpDir, `${SESSION_UUID}.jsonl`);
  const content = [
    userLine('What is my Jira account?'),
    assistantTextLine('Let me check.'),
    toolUseLine('mcp__atlassian__jira_get_user', { email: 'roger@example.com' }),
    toolResultLine(JSON.stringify({ accountId: JIRA_ACCOUNT_ID, displayName: 'Roger' })),
    assistantTextLine(`Your account id is ${JIRA_ACCOUNT_ID}`, '2026-01-15T10:03:00Z', 'a-final'),
  ].join('\n');
  fs.writeFileSync(sessionFilePath, content);

  // Register the session so session_id scope resolves to this file.
  const assistantRow = await client.query<{ id: string }>(
    `SELECT id FROM assistants WHERE handle = 'claude-code' LIMIT 1`
  );
  await client.query(
    `INSERT INTO sessions (id, assistant_id, file_path, file_size, message_count, nickname)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [SESSION_UUID, assistantRow.rows[0].id, sessionFilePath, fs.statSync(sessionFilePath).size, 5, 'griptest']
  );
});

// ── Tests ───────────────────────────────────────────────────────────

describe('POST /api/sessions/grep', () => {
  it('requires a pattern', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/sessions/grep',
      payload: { session_id: SESSION_UUID },
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.payload).error).toMatch(/pattern/);
  });

  it('requires at least one scope filter', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/sessions/grep',
      payload: { pattern: 'anything' },
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.payload).error).toMatch(/scope/i);
  });

  it('finds a literal Jira account id inside a tool_result block', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/sessions/grep',
      payload: { pattern: JIRA_ACCOUNT_ID, session_id: SESSION_UUID },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.matches.length).toBeGreaterThanOrEqual(2); // tool_result + final assistant line
    const toolResultHit = body.matches.find((m: any) => m.excerpt.includes('tool_result'));
    expect(toolResultHit).toBeDefined();
    expect(toolResultHit.role).toBe('user');
    expect(toolResultHit.excerpt).toContain(JIRA_ACCOUNT_ID);
    expect(body.text).toContain('Found');
    expect(body.text).toContain(JIRA_ACCOUNT_ID);
  });

  it('returns zero matches cleanly when nothing matches', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/sessions/grep',
      payload: { pattern: 'xyznoexist999', session_id: SESSION_UUID },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.matches).toHaveLength(0);
    expect(body.text).toMatch(/No matches/);
  });

  it('resolves scope by nickname across sessions', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/sessions/grep',
      payload: { pattern: 'Jira account', nickname: 'griptest' },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.files_scanned).toBe(1);
    expect(body.scope).toContain('nickname=griptest');
    expect(body.matches.length).toBeGreaterThan(0);
  });

  it('resolves nickname through named identity members before legacy nickname fallback', async () => {
    const firstSession = await client.query<{ id: string }>(
      `SELECT id FROM sessions WHERE id = $1`,
      [SESSION_UUID]
    );
    const assistantRow = await client.query<{ id: string }>(
      `SELECT id FROM assistants WHERE handle = 'claude-code' LIMIT 1`
    );

    const secondPath = path.join(tmpDir, `${SECOND_SESSION_UUID}.jsonl`);
    fs.writeFileSync(secondPath, [
      userLine('What is my Jira account in the successor session?', '2026-01-16T10:00:00Z', 'u-2'),
      assistantTextLine('The successor session can still search by name.', '2026-01-16T10:01:00Z', 'a-2'),
    ].join('\n'));

    const secondSession = await client.query<{ id: string }>(
      `INSERT INTO sessions (id, assistant_id, file_path, file_size, message_count, nickname)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id`,
      [SECOND_SESSION_UUID, assistantRow.rows[0].id, secondPath, fs.statSync(secondPath).size, 2, 'griptest~1']
    );

    const identity = await client.query<{ id: string }>(
      `INSERT INTO session_identities (name, normalized_name, current_session_id)
       VALUES ('griptest', 'griptest', $1)
       RETURNING id`,
      [secondSession.rows[0].id]
    );
    await client.query(
      `INSERT INTO session_identity_members (identity_id, session_id)
       VALUES ($1, $2), ($1, $3)`,
      [identity.rows[0].id, firstSession.rows[0].id, secondSession.rows[0].id]
    );

    const res = await app.inject({
      method: 'POST',
      url: '/api/sessions/grep',
      payload: { pattern: 'Jira account', nickname: 'griptest' },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.files_scanned).toBe(2);
    expect(body.scope).toContain('identity=griptest');
    expect(body.matches.length).toBeGreaterThan(1);
  });

  it('supports case-insensitive match by default', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/sessions/grep',
      payload: { pattern: 'JIRA ACCOUNT', session_id: SESSION_UUID },
    });
    const body = JSON.parse(res.payload);
    expect(body.matches.length).toBeGreaterThan(0);
  });

  it('respects case_sensitive=true', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/sessions/grep',
      payload: { pattern: 'JIRA ACCOUNT', session_id: SESSION_UUID, case_sensitive: true },
    });
    const body = JSON.parse(res.payload);
    expect(body.matches).toHaveLength(0);
  });

  it('supports regex mode', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/sessions/grep',
      payload: { pattern: 'account[Ii]d', session_id: SESSION_UUID, is_regex: true },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.matches.length).toBeGreaterThan(0);
  });

  it('returns 404 when session_id has no on-disk file', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/sessions/grep',
      payload: { pattern: 'x', session_id: '99999999-0000-0000-0000-000000000000' },
    });
    expect(res.statusCode).toBe(404);
  });
});

describe('GET /api/sessions/:id/raw search', () => {
  it('searches the full raw record, including tool inputs and results', async () => {
    const resultResponse = await app.inject({
      method: 'GET',
      url: `/api/sessions/${SESSION_UUID}/raw?q=${encodeURIComponent(JIRA_ACCOUNT_ID)}&limit=10`,
    });

    expect(resultResponse.statusCode).toBe(200);
    const resultBody = JSON.parse(resultResponse.payload);
    expect(resultBody.pagination.total_count).toBe(2);
    expect(resultBody.session.entry_count).toBe(5);
    expect(resultBody.session.entries).toHaveLength(2);

    const inputResponse = await app.inject({
      method: 'GET',
      url: `/api/sessions/${SESSION_UUID}/raw?q=roger%20example.com&limit=10`,
    });

    expect(inputResponse.statusCode).toBe(200);
    const inputBody = JSON.parse(inputResponse.payload);
    expect(inputBody.pagination.total_count).toBe(1);
    expect(inputBody.session.entries[0].message.content[0].type).toBe('tool_use');
  });
});

describe('named identity session search scoping', () => {
  async function getAssistantId() {
    const assistantRow = await client.query<{ id: string }>(
      `SELECT id FROM assistants WHERE handle = 'claude-code' LIMIT 1`
    );
    return assistantRow.rows[0].id;
  }

  async function getFixtureSessionId() {
    const session = await client.query<{ id: string }>(
      `SELECT id FROM sessions WHERE id = $1`,
      [SESSION_UUID]
    );
    return session.rows[0].id;
  }

  async function insertSearchSession(sessionId: string, nickname: string, content: string, startedAt: string) {
    const assistantId = await getAssistantId();
    const session = await client.query<{ id: string }>(
      `INSERT INTO sessions (id, assistant_id, file_path, file_size, message_count, nickname, started_at)
       VALUES ($1, $2, $3, 10, 1, $4, $5)
       RETURNING id`,
      [sessionId, assistantId, `/tmp/${sessionId}.jsonl`, nickname, startedAt]
    );
    await client.query(
      `INSERT INTO session_chunks (session_id, chunk_index, content, message_count)
       VALUES ($1, 0, $2, 1)`,
      [session.rows[0].id, content]
    );
    return session.rows[0].id;
  }

  async function createIdentity(currentSessionDbId: string, memberDbIds: string[]) {
    const identity = await client.query<{ id: string }>(
      `INSERT INTO session_identities (name, normalized_name, current_session_id)
       VALUES ('griptest', 'griptest', $1)
       RETURNING id`,
      [currentSessionDbId]
    );
    for (const memberDbId of memberDbIds) {
      await client.query(
        `INSERT INTO session_identity_members (identity_id, session_id)
         VALUES ($1, $2)`,
        [identity.rows[0].id, memberDbId]
      );
    }
  }

  it('scopes fulltext transcript search to all members of a named identity', async () => {
    const firstDbId = await getFixtureSessionId();
    await client.query(
      `INSERT INTO session_chunks (session_id, chunk_index, content, message_count)
       VALUES ($1, 0, 'old griptest session discussed migration design', 1)`,
      [firstDbId]
    );
    const secondDbId = await insertSearchSession(
      SECOND_SESSION_UUID,
      'griptest~1',
      'new griptest session also discussed migration design',
      '2026-01-02T10:00:00Z'
    );
    await insertSearchSession(
      '00000000-0000-7000-8000-850e81a74bb3',
      'other',
      'unrelated session also discussed migration design',
      '2026-01-03T10:00:00Z'
    );
    await createIdentity(secondDbId, [firstDbId, secondDbId]);

    const named = await app.inject({
      method: 'GET',
      url: '/api/sessions/search?q=migration&session_name=griptest&limit=10',
    });

    expect(named.statusCode).toBe(200);
    const namedIds = JSON.parse(named.payload).results.map((result: any) => result.id).sort();
    expect(namedIds).toEqual([SESSION_UUID, SECOND_SESSION_UUID].sort());

    const physical = await app.inject({
      method: 'GET',
      url: `/api/sessions/search?q=migration&session_id=${SECOND_SESSION_UUID}&limit=10`,
    });

    expect(physical.statusCode).toBe(200);
    const physicalIds = JSON.parse(physical.payload).results.map((result: any) => result.id);
    expect(physicalIds).toEqual([SECOND_SESSION_UUID]);
  });

  it('returns one result per session instead of letting repeated chunks consume the limit', async () => {
    const firstDbId = await getFixtureSessionId();
    await client.query(
      `INSERT INTO session_chunks (session_id, chunk_index, content, message_count)
       VALUES
         ($1, 0, 'needle appears in the first discussion', 1),
         ($1, 1, 'needle appears again in the implementation', 1),
         ($1, 2, 'needle appears a third time in the report', 1)`,
      [firstDbId]
    );
    const secondDbId = await insertSearchSession(
      SECOND_SESSION_UUID,
      'other',
      'needle appears in another session',
      '2026-01-02T10:00:00Z'
    );

    const response = await app.inject({
      method: 'GET',
      url: '/api/sessions/search?q=needle&limit=2',
    });

    expect(response.statusCode).toBe(200);
    const results = JSON.parse(response.payload).results;
    expect(results.map((result: any) => result.id).sort()).toEqual(
      [firstDbId, secondDbId].sort()
    );
    expect(results.find((result: any) => result.id === firstDbId).match_count).toBe(3);
  });

  it('ranks an exact older phrase above a weaker recent token match', async () => {
    const firstDbId = await getFixtureSessionId();
    await client.query(
      `UPDATE sessions SET started_at = '2024-01-01T10:00:00Z' WHERE id = $1`,
      [firstDbId]
    );
    await client.query(
      `INSERT INTO session_chunks (session_id, chunk_index, content, message_count)
       VALUES ($1, 0, 'semantic search timed out while loading the session', 1)`,
      [firstDbId]
    );
    await insertSearchSession(
      SECOND_SESSION_UUID,
      'recent',
      'semantic tools make search fast even when requests have timed out',
      '2026-01-02T10:00:00Z'
    );

    const response = await app.inject({
      method: 'GET',
      url: '/api/sessions/search?q=semantic%20search%20timed%20out&limit=2',
    });

    expect(response.statusCode).toBe(200);
    const results = JSON.parse(response.payload).results;
    expect(results.map((result: any) => result.id)).toEqual([firstDbId, SECOND_SESSION_UUID]);
  });

  it('lists identity members when nickname matches a named identity', async () => {
    const firstDbId = await getFixtureSessionId();
    const secondDbId = await insertSearchSession(
      SECOND_SESSION_UUID,
      'griptest~1',
      'new griptest transcript',
      '2026-01-02T10:00:00Z'
    );
    await insertSearchSession(
      '00000000-0000-7000-8000-850e81a74bb3',
      'griptest-sidecar',
      'legacy prefix match that is not a member',
      '2026-01-03T10:00:00Z'
    );
    await createIdentity(secondDbId, [firstDbId, secondDbId]);

    const response = await app.inject({
      method: 'GET',
      url: '/api/sessions?nickname=griptest&limit=10',
    });

    expect(response.statusCode).toBe(200);
    const ids = JSON.parse(response.payload).sessions.map((session: any) => session.id).sort();
    expect(ids).toEqual([SESSION_UUID, SECOND_SESSION_UUID].sort());
  });
});

describe('GET /api/sessions — meta_q metadata search', () => {
  beforeEach(async () => {
    const a = await client.query<{ id: string }>(
      `SELECT id FROM assistants WHERE handle = 'claude-code' LIMIT 1`
    );
    const assistantId = a.rows[0].id;

    const proj = await client.query<{ id: string }>(
      `INSERT INTO projects (name, handle, display_name)
       VALUES ('Meta Search Proj', 'meta-search-proj', 'Meta Search Proj')
       ON CONFLICT (handle) DO UPDATE SET name = EXCLUDED.name
       RETURNING id`
    );
    const projectId = proj.rows[0].id;

    // Three sessions with distinct metadata; none mention the others' terms.
    await client.query(
      `INSERT INTO sessions (id, assistant_id, file_path, file_size, message_count, name, nickname, summary, project_id)
       VALUES
         ('11111111-0000-0000-0000-000000000001', $1, '/tmp/meta-s1.jsonl', 10, 1, 'Refactor the auth layer', 'daveen', 'Short label about tokens', $2),
         ('22222222-0000-0000-0000-000000000002', $1, '/tmp/meta-s2.jsonl', 10, 1, 'Unrelated work', 'zelda', 'nothing notable here', NULL),
         ('33333333-0000-0000-0000-000000000003', $1, '/tmp/meta-s3.jsonl', 10, 1, NULL, NULL, NULL, $2)`,
      [assistantId, projectId]
    );
  });

  afterAll(async () => {
    await client.query(`DELETE FROM projects WHERE handle = 'meta-search-proj'`);
  });

  it('matches on nickname', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/sessions?meta_q=daveen' });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.sessions).toHaveLength(1);
    expect(body.sessions[0].id).toBe('11111111-0000-0000-0000-000000000001');
  });

  it('matches on session name, case-insensitive substring', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/sessions?meta_q=AUTH' });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.sessions.map((s: any) => s.id)).toContain('11111111-0000-0000-0000-000000000001');
  });

  it('matches on the short summary label', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/sessions?meta_q=tokens' });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.sessions.map((s: any) => s.id)).toContain('11111111-0000-0000-0000-000000000001');
  });

  it('matches on project handle', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/sessions?meta_q=meta-search-proj' });
    expect(res.statusCode).toBe(200);
    const ids = JSON.parse(res.payload).sessions.map((s: any) => s.id);
    expect(ids).toContain('11111111-0000-0000-0000-000000000001');
    expect(ids).toContain('33333333-0000-0000-0000-000000000003');
    expect(ids).not.toContain('22222222-0000-0000-0000-000000000002');
  });

  it('returns nothing for an unmatched term', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/sessions?meta_q=zzznotfound' });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload).sessions).toHaveLength(0);
  });
});
