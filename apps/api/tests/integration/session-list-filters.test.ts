import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import sessionSearchRoutes from '../../src/routes/session-search';
import { ARTIFACT_CONTINUATION } from '../fixtures/claude-artifact-continuation';

// Four seeded sessions covering the filter matrix:
//   LABELED   — nickname + summary + many messages
//   NO_SUM    — nickname, no summary
//   BARE_STUB — no nickname, no summary, 2 messages
//   EMPTY_SUM — no nickname, empty-string summary, 0 messages
const LABELED = 'f1aa1111-0000-0000-0000-000000000001';
const NO_SUM = 'f1aa1111-0000-0000-0000-000000000002';
const BARE_STUB = 'f1aa1111-0000-0000-0000-000000000003';
const EMPTY_SUM = 'f1aa1111-0000-0000-0000-000000000004';
const ALL_IDS = [LABELED, NO_SUM, BARE_STUB, EMPTY_SUM];

describe('GET /api/sessions — unnamed-session filters', () => {
  let app: FastifyInstance;
  let client: Client;
  let assistantId: string;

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
    await client.query('DELETE FROM sessions WHERE id = ANY($1::text[])', [ALL_IDS]);
    await client.end();
    await app.close();
  });

  beforeEach(async () => {
    await client.query('DELETE FROM sessions WHERE id = ANY($1::text[])', [ALL_IDS]);
    await client.query(
      `INSERT INTO sessions (id, assistant_id, file_path, nickname, summary, message_count) VALUES
       ($1, $5, '/tmp/filters-labeled.jsonl', 'alpha', 'Built the widget page and reported it to beta', 50),
       ($2, $5, '/tmp/filters-nosum.jsonl', 'beta', NULL, 10),
       ($3, $5, '/tmp/filters-stub.jsonl', NULL, NULL, 2),
       ($4, $5, '/tmp/filters-emptysum.jsonl', NULL, '', 0)`,
      [LABELED, NO_SUM, BARE_STUB, EMPTY_SUM, assistantId]
    );
  });

  /** Fetch session_ids returned for a query string, restricted to our seeded rows */
  async function fetchSeeded(queryString: string): Promise<string[]> {
    const response = await app.inject({ method: 'GET', url: `/api/sessions?${queryString}` });
    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.payload);
    return (body.sessions as Array<{ session_id: string }>)
      .map(s => s.id)
      .filter(id => ALL_IDS.includes(id));
  }

  it('no_summary=true returns only sessions missing a summary (null or empty)', async () => {
    const ids = await fetchSeeded('no_summary=true&limit=100');
    expect(ids).not.toContain(LABELED);
    expect(ids).toContain(NO_SUM);
    expect(ids).toContain(BARE_STUB);
    expect(ids).toContain(EMPTY_SUM);
  });

  it('no_nickname=true returns only sessions missing a nickname', async () => {
    const ids = await fetchSeeded('no_nickname=true&limit=100');
    expect(ids).not.toContain(LABELED);
    expect(ids).not.toContain(NO_SUM);
    expect(ids).toContain(BARE_STUB);
    expect(ids).toContain(EMPTY_SUM);
  });

  it('max_messages caps by message_count with null counted as 0', async () => {
    const ids = await fetchSeeded('max_messages=2&limit=100');
    expect(ids).not.toContain(LABELED);
    expect(ids).not.toContain(NO_SUM);
    expect(ids).toContain(BARE_STUB);
    expect(ids).toContain(EMPTY_SUM);
  });

  it.each(['This session is being continued',ARTIFACT_CONTINUATION])('reports messages after the latest compaction without counting the marker (%s)', async continuation => {
    await client.query(
      `INSERT INTO session_chunks (session_id, chunk_index, content, message_count) VALUES
         ($1, 0, 'before', 4), ($1, 1, $2, 3), ($1, 2, 'later', 5)`,
      [LABELED,`User: ${continuation}`]
    );
    await client.query(
      `INSERT INTO session_compactions (session_id, chunk_index, kind, content)
       VALUES ($1, 1, 'continuation', 'marker')`, [LABELED]
    );
    const response = await app.inject({ method: 'GET', url: `/api/sessions?session_id=${LABELED}` });
    expect(response.statusCode).toBe(200);
    const session = JSON.parse(response.payload).sessions[0];
    expect(session.message_count).toBe(50);
    expect(session.messages_since_compaction).toBe(7);
  });

  it.each(['This session is being continued',ARTIFACT_CONTINUATION])('leaves the count unavailable when turns precede its marker (%s)', async continuation => {
    await client.query(
      `INSERT INTO session_chunks (session_id, chunk_index, content, message_count)
       VALUES ($1, 0, $2, 3)`,
      [LABELED, `User: earlier\n\nUser: ${continuation}\n\nAssistant: later`]
    );
    await client.query(
      `INSERT INTO session_compactions (session_id, chunk_index, kind, content)
       VALUES ($1, 0, 'continuation', 'User: This session is being continued')`, [LABELED]
    );
    const response = await app.inject({ method: 'GET', url: `/api/sessions?session_id=${LABELED}` });
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.payload).sessions[0].messages_since_compaction).toBeNull();
  });

  it('filters compose (no_summary + no_nickname + max_messages)', async () => {
    const ids = await fetchSeeded('no_summary=true&no_nickname=true&max_messages=2&limit=100');
    expect(ids.sort()).toEqual([BARE_STUB, EMPTY_SUM].sort());
  });

  it('non-true values are ignored', async () => {
    const ids = await fetchSeeded('no_summary=false&no_nickname=0&limit=100');
    expect(ids).toContain(LABELED);
    expect(ids).toContain(NO_SUM);
    expect(ids).toContain(BARE_STUB);
    expect(ids).toContain(EMPTY_SUM);
  });

  it('name_q matches the session name/nickname only, not summary text', async () => {
    // LABELED's summary mentions "beta", which is BARE_STUB-adjacent noise:
    // the nickname belongs to NO_SUM. A name filter must not return LABELED
    // just because its summary says the word.
    const ids = await fetchSeeded('name_q=beta&limit=100');
    expect(ids).toEqual([NO_SUM]);
  });

  it('meta_q still matches summary text (broader than name_q)', async () => {
    // Same term, broader param — LABELED comes back via its summary.
    const ids = await fetchSeeded('meta_q=beta&limit=100');
    expect(ids.sort()).toEqual([LABELED, NO_SUM].sort());
  });

  it('name_q is case-insensitive and matches substrings', async () => {
    const ids = await fetchSeeded('name_q=ALPH&limit=100');
    expect(ids).toEqual([LABELED]);
  });

  it('name_q composes with the other filters', async () => {
    // alpha has a summary, so no_summary excludes it and nothing remains
    const ids = await fetchSeeded('name_q=alpha&no_summary=true&limit=100');
    expect(ids).toEqual([]);
  });

  it('session_ids returns only the exact comma-separated session IDs', async () => {
    const ids = await fetchSeeded(`session_ids=${LABELED},${BARE_STUB}&limit=100`);
    expect(ids.sort()).toEqual([LABELED, BARE_STUB].sort());
  });

  it('session_ids rejects more than 100 IDs', async () => {
    const ids = Array.from({ length: 101 }, (_, index) => `session-${index}`).join(',');
    const response = await app.inject({
      method: 'GET',
      url: `/api/sessions?session_ids=${ids}`,
    });
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.payload).error).toMatch(/at most 100/);
  });

  it('sort=message_count orders by message count in both directions', async () => {
    const desc = await fetchSeeded('sort=message_count&order=desc&limit=100');
    expect(desc).toEqual([LABELED, NO_SUM, BARE_STUB, EMPTY_SUM]);

    const asc = await fetchSeeded('sort=message_count&order=asc&limit=100');
    expect(asc).toEqual([EMPTY_SUM, BARE_STUB, NO_SUM, LABELED]);
  });

  it('sort=name orders by nickname, putting unnamed sessions last', async () => {
    const asc = await fetchSeeded('sort=name&order=asc&limit=100');
    // alpha then beta; the two nickname-less rows sort NULLS LAST
    expect(asc.slice(0, 2)).toEqual([LABELED, NO_SUM]);
    expect(asc.slice(2).sort()).toEqual([BARE_STUB, EMPTY_SUM].sort());
  });

  it('sort=name descending reverses the named rows', async () => {
    const desc = await fetchSeeded('sort=name&order=desc&limit=100');
    // NULLS LAST applies to both directions, so unnamed rows stay at the end
    expect(desc.slice(0, 2)).toEqual([NO_SUM, LABELED]);
  });

  it('an unknown sort field falls back to started_at instead of erroring', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/sessions?sort=id;DROP TABLE sessions&limit=100',
    });
    expect(response.statusCode).toBe(200);
    // The table is intact and the seeded rows still come back
    const ids = await fetchSeeded('limit=100');
    expect(ids.sort()).toEqual([...ALL_IDS].sort());
  });

  it('an unknown order value falls back to desc instead of erroring', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/sessions?sort=message_count&order=DESC;SELECT 1&limit=100',
    });
    expect(response.statusCode).toBe(200);
    // Falls back to DESC rather than injecting or 500ing
    const ids = (JSON.parse(response.payload).sessions as Array<{ session_id: string }>)
      .map(s => s.id)
      .filter(id => ALL_IDS.includes(id));
    expect(ids).toEqual([LABELED, NO_SUM, BARE_STUB, EMPTY_SUM]);
  });

  it('order is case-insensitive', async () => {
    const ids = await fetchSeeded('sort=message_count&order=ASC&limit=100');
    expect(ids).toEqual([EMPTY_SUM, BARE_STUB, NO_SUM, LABELED]);
  });

  it('sort=project is accepted and returns the seeded rows', async () => {
    // All four seeds have a NULL project, so this asserts the join-backed
    // expression runs without error rather than a specific ordering.
    const ids = await fetchSeeded('sort=project&order=asc&limit=100');
    expect(ids.sort()).toEqual([...ALL_IDS].sort());
  });

  it('pagination total reflects the filtered set', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/sessions?no_summary=true&no_nickname=true&session_id=f1aa1111&limit=100',
    });
    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.payload);
    expect(body.pagination.total).toBe(2);
  });
});
