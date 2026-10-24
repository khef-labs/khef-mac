import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import sessionSearchRoutes from '../../src/routes/session-search';

const SESSION_UUID = 'c0111111-2222-3333-4444-555566667777';

describe('Session compactions endpoint', () => {
  let app: FastifyInstance;
  let client: Client;
  let assistantId: string;
  let sessionDbId: string;

  beforeAll(async () => {
    app = Fastify();
    app.register(sessionSearchRoutes, { prefix: '/api/sessions' });
    await app.ready();
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    const a = await client.query<{ id: string }>("SELECT id FROM assistants WHERE handle = 'claude-code'");
    assistantId = a.rows[0].id;
  });

  afterAll(async () => {
    await client.query('DELETE FROM sessions WHERE id = $1', [SESSION_UUID]);
    await client.end();
    await app.close();
  });

  beforeEach(async () => {
    await client.query('DELETE FROM sessions WHERE id = $1', [SESSION_UUID]);
    const s = await client.query<{ id: string }>(
      `INSERT INTO sessions (id, assistant_id, file_path) VALUES ($1, $2, $3) RETURNING id`,
      [SESSION_UUID, assistantId, '/tmp/test-compactions.jsonl']
    );
    sessionDbId = s.rows[0].id;
    // Inserted out of chunk order to prove the endpoint sorts by chunk_index.
    // chunk 0 carries a real event_at; chunk 5 leaves it NULL (unknowable —
    // e.g. a row that predates the column and hasn't re-synced).
    await client.query(
      `INSERT INTO session_compactions (session_id, chunk_index, kind, content, event_at) VALUES
       ($1, 5, 'context_compaction', 'Assistant: [Tool: context_compaction] done', NULL),
       ($1, 0, 'continuation', 'User: This session is being continued...', '2026-05-14T23:22:16.254Z')`,
      [sessionDbId]
    );
  });

  it('returns compactions ordered by chunk_index DESC (most recent first)', async () => {
    const response = await app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionDbId}/compactions`,
    });
    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.payload);
    expect(body.compactions).toHaveLength(2);
    // Most recent (highest chunk_index) first.
    expect(body.compactions.map((c: any) => c.chunk_index)).toEqual([5, 0]);
    expect(body.compactions.map((c: any) => c.kind)).toEqual(['context_compaction', 'continuation']);
    // event_at carries the real /compact time; null when unknowable.
    // chunk 5 (newest) has NULL event_at; chunk 0 (oldest) carries May 14.
    expect(body.compactions[0]).toHaveProperty('id');
    expect(body.compactions[0]).toHaveProperty('created_at');
    expect(body.compactions[0]).toHaveProperty('event_at');
    expect(body.compactions[0].event_at).toBeNull();
    expect(body.compactions[1].content).toContain('This session is being continued');
    expect(new Date(body.compactions[1].event_at).toISOString()).toBe('2026-05-14T23:22:16.254Z');
  });

  it('deletes a single compaction for the session', async () => {
    const listResponse = await app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionDbId}/compactions`,
    });
    const listBody = JSON.parse(listResponse.payload);
    const targetId = listBody.compactions[0].id;

    const deleteResponse = await app.inject({
      method: 'DELETE',
      url: `/api/sessions/${sessionDbId}/compactions/${targetId}`,
    });
    expect(deleteResponse.statusCode).toBe(204);

    const remaining = await client.query(
      'SELECT id FROM session_compactions WHERE session_id = $1 ORDER BY chunk_index',
      [sessionDbId]
    );
    expect(remaining.rows.map(r => r.id)).not.toContain(targetId);
    expect(remaining.rows).toHaveLength(1);
  });

  it('returns 404 when deleting a compaction from another session', async () => {
    const other = await client.query<{ id: string }>(
      `INSERT INTO sessions (id, assistant_id, file_path) VALUES ($1, $2, $3) RETURNING id`,
      ['c0888888-0000-0000-0000-000000000000', assistantId, '/tmp/test-other-compaction-delete.jsonl']
    );
    try {
      const list = await client.query<{ id: string }>(
        'SELECT id FROM session_compactions WHERE session_id = $1 LIMIT 1',
        [sessionDbId]
      );
      const response = await app.inject({
        method: 'DELETE',
        url: `/api/sessions/${other.rows[0].id}/compactions/${list.rows[0].id}`,
      });
      expect(response.statusCode).toBe(404);
    } finally {
      await client.query('DELETE FROM sessions WHERE id = $1', [other.rows[0].id]);
    }
  });

  it('resolves the session by its id', async () => {
    const response = await app.inject({
      method: 'GET',
      url: `/api/sessions/${SESSION_UUID}/compactions`,
    });
    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.payload);
    expect(body.compactions).toHaveLength(2);
  });

  it('returns an empty array for a session with no compactions', async () => {
    const other = await client.query<{ id: string }>(
      `INSERT INTO sessions (id, assistant_id, file_path) VALUES ($1, $2, $3) RETURNING id`,
      ['c0999999-0000-0000-0000-000000000000', assistantId, '/tmp/test-no-compactions.jsonl']
    );
    try {
      const response = await app.inject({
        method: 'GET',
        url: `/api/sessions/${other.rows[0].id}/compactions`,
      });
      expect(response.statusCode).toBe(200);
      expect(JSON.parse(response.payload).compactions).toEqual([]);
    } finally {
      await client.query('DELETE FROM sessions WHERE id = $1', [other.rows[0].id]);
    }
  });

  it('returns 404 for an unknown session id', async () => {
    const response = await app.inject({
      method: 'GET',
      url: `/api/sessions/c0000000-dead-beef-0000-000000000000/compactions`,
    });
    expect(response.statusCode).toBe(404);
  });

  it('saves a Codex model account only on the exact event and keeps it separate from the marker', async () => {
    const codexId = 'c0777777-0000-0000-0000-000000000000';
    const codexAssistant = await client.query<{ id: string }>("SELECT id FROM assistants WHERE handle = 'codex-cli'");
    await client.query(
      'INSERT INTO sessions (id, assistant_id, file_path) VALUES ($1, $2, $3)',
      [codexId, codexAssistant.rows[0].id, '/tmp/nonexistent-codex-compaction.jsonl']
    );
    try {
      await client.query(
        `INSERT INTO session_compactions (session_id, chunk_index, kind, content, event_at) VALUES
         ($1, 0, 'context_compaction', 'opaque marker one', '2026-10-14T10:00:00Z'),
         ($1, 1, 'context_compaction', 'opaque marker two', '2026-10-14T11:00:00Z')`,
        [codexId]
      );
      const saved = await app.inject({
        method: 'PUT',
        url: `/api/sessions/${codexId}/compactions/2026-10-14T11%3A00%3A00Z/summary`,
        headers: { 'x-khef-caller-session-id': codexId },
        payload: { content: 'Goal: finish the identity handoff. Next: verify M2.' },
      });
      expect(saved.statusCode).toBe(200);
      expect(JSON.parse(saved.payload).event_at).toBe('2026-10-14T11:00:00.000Z');

      const listed = await app.inject({ method: 'GET', url: `/api/sessions/${codexId}/compactions` });
      expect(listed.statusCode).toBe(200);
      const [newest, oldest] = JSON.parse(listed.payload).compactions;
      expect(newest.content).toContain('Goal: finish the identity handoff');
      expect(newest.has_model_summary).toBe(true);
      expect(oldest.content).toBe('opaque marker one');
      expect(oldest.has_model_summary).toBe(false);

      const raw = await client.query<{ content: string }>(
        'SELECT content FROM session_compactions WHERE session_id = $1 AND chunk_index = 1',
        [codexId]
      );
      expect(raw.rows[0].content).toBe('opaque marker two');

      const missing = await app.inject({
        method: 'PUT',
        url: `/api/sessions/${codexId}/compactions/2026-10-14T12%3A00%3A00Z/summary`,
        headers: { 'x-khef-caller-session-id': codexId },
        payload: { content: 'Must not overwrite an older event' },
      });
      expect(missing.statusCode).toBe(409);
      const crossSession = await app.inject({
        method: 'PUT',
        url: `/api/sessions/${codexId}/compactions/2026-10-14T11%3A00%3A00Z/summary`,
        headers: { 'x-khef-caller-session-id': SESSION_UUID },
        payload: { content: 'Must not overwrite another session' },
      });
      expect(crossSession.statusCode).toBe(403);

      const deleteResponse = await app.inject({
        method: 'DELETE',
        url: `/api/sessions/${codexId}/compactions/${newest.id}`,
      });
      expect(deleteResponse.statusCode).toBe(204);
      const account = await client.query(
        'SELECT content FROM session_compaction_summaries WHERE session_id = $1',
        [codexId]
      );
      expect(account.rows).toHaveLength(0);
    } finally {
      await client.query('DELETE FROM sessions WHERE id = $1', [codexId]);
    }
  });
});
