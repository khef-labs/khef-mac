import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { TEST_DATABASE_URL } from '../setup';
import { MESSAGES_SINCE_COMPACTION_SQL } from '../../src/services/session-metrics';

// Connection-local fixtures: no global reset or persistent schema changes.
describe('messages since compaction', () => {
  let client: Client;

  beforeAll(async () => {
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    await client.query(`
      CREATE TEMP TABLE sessions (id text PRIMARY KEY);
      CREATE TEMP TABLE session_chunks (
        session_id text, chunk_index int, content text, message_count int
      );
      CREATE TEMP TABLE session_compactions (session_id text, chunk_index int);
      INSERT INTO sessions VALUES ('fixture');
    `);
  });

  afterAll(async () => {
    await client?.end();
  });

  beforeEach(async () => {
    await client.query('TRUNCATE session_chunks, session_compactions');
  });

  async function chunk(index: number, turns: string[]) {
    await client.query(
      `INSERT INTO session_chunks VALUES ('fixture', $1, $2, $3)`,
      [index, turns.join('\n\n'), turns.length],
    );
  }

  async function compact(index: number) {
    await client.query(`INSERT INTO session_compactions VALUES ('fixture', $1)`, [index]);
  }

  async function count() {
    const result = await client.query(
      `SELECT ${MESSAGES_SINCE_COMPACTION_SQL} AS count FROM sessions s`,
    );
    return result.rows[0].count;
  }

  it.each([
    'User: This session is being continued from a previous conversation.',
    'Assistant: [Tool: context_compaction]',
  ])('excludes consecutive and chunk-boundary pings after %s', async marker => {
    await chunk(0, ['User: Live message from kdag: ping', 'Assistant: earlier']);
    await chunk(1, [
      marker,
      'User: Live message from kdag: ping',
      'User: Live message from kdag: ping',
      'Assistant: Pong.',
    ]);
    await chunk(2, [
      'User: Live message from kdag: ping',
      'User: actual work',
      'User: ping',
      'User: Live message from kdag: ping\n ',
    ]);
    await compact(1);
    expect(await count()).toBe(2);
  });

  it('retains meaningful messages mentioning ping and assistant replies', async () => {
    await chunk(0, [
      'User: This session is being continued',
      'User: Live message from kdag: ping failed; please investigate',
      'User: ping the API',
      'User: Please exclude "Live message from kdag: ping"',
      'User: Live message from kdag: ping\nwith extra instructions',
      'Assistant: ping',
      'Assistant: Pong.',
    ]);
    await compact(0);
    expect(await count()).toBe(6);
  });

  it('reports zero when every post-compaction message is a ping', async () => {
    await chunk(0, ['User: This session is being continued']);
    await chunk(1, ['User: Live message from kdag: ping', 'User: ping']);
    await compact(0);
    expect(await count()).toBe(0);
  });

  it('counts only after the most recent compaction', async () => {
    await chunk(0, ['User: This session is being continued', 'User: old work']);
    await chunk(1, ['User: This session is being continued', 'User: Live message from kdag: ping']);
    await chunk(2, ['Assistant: current work']);
    await compact(0);
    await compact(1);
    expect(await count()).toBe(1);
  });

  it('preserves unavailable counts without a compaction or for mixed legacy chunks', async () => {
    await chunk(0, [
      'User: earlier',
      'User: This session is being continued',
      'User: Live message from kdag: ping',
    ]);
    expect(await count()).toBeNull();
    await compact(0);
    expect(await count()).toBeNull();
  });
});
