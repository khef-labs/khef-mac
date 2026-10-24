import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import sessionSearchRoutes from '../../src/routes/session-search';

const SESSION_ID = '019f8f71-8f67-7c38-9e85-111111111111';

describe('GET /api/sessions/:id/raw for Codex', () => {
  let app: FastifyInstance;
  let client: Client;
  let transcriptDir: string;

  beforeAll(async () => {
    transcriptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-raw-session-'));
    const filePath = path.join(transcriptDir, `rollout-2026-09-23T12-00-00-${SESSION_ID}.jsonl`);
    fs.writeFileSync(filePath, [
      JSON.stringify({ type: 'session_meta', payload: { id: SESSION_ID, cwd: '/tmp/project' } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'token_count' } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'latest user turn' }] } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'latest assistant turn' }] } }),
    ].join('\n'));

    app = Fastify();
    app.register(sessionSearchRoutes, { prefix: '/api/sessions' });
    await app.ready();

    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    const assistant = await client.query<{ id: string }>(
      "SELECT id FROM assistants WHERE handle = 'codex-cli' LIMIT 1"
    );
    await client.query('DELETE FROM sessions WHERE id = $1', [SESSION_ID]);
    await client.query(
      `INSERT INTO sessions (id, assistant_id, file_path, project_dir)
       VALUES ($1, $2, $3, '/tmp/project')`,
      [SESSION_ID, assistant.rows[0].id, filePath]
    );
  });

  afterAll(async () => {
    await client.query('DELETE FROM sessions WHERE id = $1', [SESSION_ID]);
    await client.end();
    await app.close();
    fs.rmSync(transcriptDir, { recursive: true, force: true });
  });

  it('returns the last N raw records from the synced timestamped file path', async () => {
    const response = await app.inject({
      method: 'GET',
      url: `/api/sessions/${SESSION_ID}/raw?tail=2`,
    });

    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.payload);
    expect(body.session.entry_count).toBe(4);
    expect(body.session.entries).toHaveLength(2);
    expect(body.session.entries[0].payload.content[0].text).toBe('latest user turn');
    expect(body.session.entries[1].payload.content[0].text).toBe('latest assistant turn');
    expect(body.pagination).toMatchObject({ total_count: 4, limit: 2, offset: 2, has_more: false });
  });
});
