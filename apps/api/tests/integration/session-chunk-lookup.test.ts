import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import sessionSearchRoutes from '../../src/routes/session-search';

const SESSION_ID = 'chunk-lookup-session';
const CHUNK_ID = '00000000-0000-7000-8000-4c871bc9c789';
const MISSING_CHUNK_ID = '00000000-0000-7000-8000-c84059721b83';
const PROJECT_HANDLE = 'chunk-lookup-project';

describe('GET /api/sessions/chunks/:chunkId', () => {
  let app: FastifyInstance;
  let client: Client;
  let assistantId: string;
  let projectId: string;

  beforeAll(async () => {
    app = Fastify();
    app.register(sessionSearchRoutes, { prefix: '/api/sessions' });
    await app.ready();

    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    const assistant = await client.query<{ id: string }>(
      "SELECT id FROM assistants WHERE handle = 'codex-cli' LIMIT 1"
    );
    assistantId = assistant.rows[0].id;
    const project = await client.query<{ id: string }>(
      `INSERT INTO projects (name, handle, display_name, path)
       VALUES ('Chunk Lookup Project', $1, 'Chunk Lookup Project', '/tmp/chunk-lookup-project')
       ON CONFLICT (handle) DO UPDATE SET display_name = EXCLUDED.display_name
       RETURNING id`,
      [PROJECT_HANDLE]
    );
    projectId = project.rows[0].id;
  });

  afterAll(async () => {
    await client.query('DELETE FROM sessions WHERE id = $1', [SESSION_ID]);
    await client.query('DELETE FROM projects WHERE id = $1', [projectId]);
    await client.end();
    await app.close();
  });

  beforeEach(async () => {
    await client.query('DELETE FROM sessions WHERE id = $1', [SESSION_ID]);
    await client.query(
      `INSERT INTO sessions
         (id, assistant_id, project_id, file_path, project_dir, status, nickname,
          name, summary, message_count, started_at)
       VALUES ($1, $2, $3, '/tmp/chunk-lookup.jsonl', '-chunk-lookup', 'inactive',
               'teena', 'Artifact queue discussion', 'Discussed a filesystem queue', 7, NOW())`,
      [SESSION_ID, assistantId, projectId]
    );
    await client.query(
      `INSERT INTO session_chunks (id, session_id, chunk_index, content, message_count)
       VALUES ($1, $2, 12, 'Assistant: queue the artifact in khef-resources', 1)`,
      [CHUNK_ID, SESSION_ID]
    );
  });

  it('returns the full chunk and parent session metadata', async () => {
    const response = await app.inject({
      method: 'GET',
      url: `/api/sessions/chunks/${CHUNK_ID}`,
    });

    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.payload);
    expect(body.chunk).toEqual({
      id: CHUNK_ID,
      session_id: SESSION_ID,
      chunk_index: 12,
      message_count: 1,
      content: 'Assistant: queue the artifact in khef-resources',
    });
    expect(body.session.id).toBe(SESSION_ID);
    expect(body.session.nickname).toBe('teena');
    expect(body.session.assistant.handle).toBe('codex-cli');
    expect(body.session.project.handle).toBe(PROJECT_HANDLE);
  });

  it('returns 404 for an unknown chunk UUID', async () => {
    const response = await app.inject({
      method: 'GET',
      url: `/api/sessions/chunks/${MISSING_CHUNK_ID}`,
    });

    expect(response.statusCode).toBe(404);
    expect(JSON.parse(response.payload)).toEqual({ error: 'Session chunk not found' });
  });

  it('returns 400 when the chunk id is not a UUID', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/sessions/chunks/not-a-uuid',
    });

    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.payload)).toEqual({ error: 'chunkId must be a UUID' });
  });
});
