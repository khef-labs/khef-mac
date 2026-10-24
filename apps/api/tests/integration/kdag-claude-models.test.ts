/**
 * Integration tests for Claude model resolution in the kdag backend.
 *
 * getClaudeModels() reads the `claude.models` settings row (a JSON array of
 * string ids or { id, label? } objects) and adds them after the stable
 * DEFAULT_CLAUDE_MODELS family aliases. It reads the settings table directly (no cache),
 * so each call reflects the current row.
 *
 * Covers:
 *   - no setting row → returns the curated fallback (which includes aliases)
 *   - setting row with string ids → appends specific ids
 *   - setting row with { id, label } objects → appends the ids only
 *   - malformed / empty setting → falls back to the curated list
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { Client } from 'pg';
import { setupTestDb, TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import { getClaudeModels, DEFAULT_CLAUDE_MODELS } from '../../src/services/kdag-executor';

const KEY = 'claude.models';

async function setSetting(client: Client, value: string) {
  await client.query(
    `INSERT INTO settings (key, value, value_type)
     VALUES ($1, $2, 'json')
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [KEY, value]
  );
}

describe('getClaudeModels (kdag backend model resolution)', () => {
  let client: Client;

  beforeAll(async () => {
    await setupTestDb();
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
  });

  afterAll(async () => {
    await client.end();
  });

  beforeEach(async () => {
    await client.query('DELETE FROM settings WHERE key = $1', [KEY]);
  });

  it('falls back to the curated default list when no setting row exists', async () => {
    const models = await getClaudeModels();
    expect(models).toEqual(DEFAULT_CLAUDE_MODELS);
    // The curated list must include the family aliases so the latest model of
    // each family is always reachable.
    expect(models).toEqual(expect.arrayContaining(['opus', 'sonnet', 'haiku', 'fable']));
    expect(models).toEqual(['opus', 'sonnet', 'haiku', 'fable']);
  });

  it('returns ids from a settings row of plain strings', async () => {
    await setSetting(client, JSON.stringify(['opus', 'claude-sonnet-4-6']));
    const models = await getClaudeModels();
    expect(models).toEqual([...DEFAULT_CLAUDE_MODELS, 'claude-sonnet-4-6']);
  });

  it('returns ids from a settings row of { id, label } objects', async () => {
    await setSetting(
      client,
      JSON.stringify([
        { id: 'claude-opus-4-8', label: 'Opus 4.8' },
        { id: 'fable', label: 'Fable (latest)' },
      ])
    );
    const models = await getClaudeModels();
    expect(models).toEqual([...DEFAULT_CLAUDE_MODELS, 'claude-opus-4-8']);
  });

  it('falls back to the curated list when the setting is an empty array', async () => {
    await setSetting(client, JSON.stringify([]));
    const models = await getClaudeModels();
    expect(models).toEqual(DEFAULT_CLAUDE_MODELS);
  });

  it('falls back to the curated list when the setting is malformed JSON', async () => {
    await setSetting(client, 'not json at all');
    const models = await getClaudeModels();
    expect(models).toEqual(DEFAULT_CLAUDE_MODELS);
  });

  it('skips non-string / id-less entries but keeps valid ones', async () => {
    await setSetting(
      client,
      JSON.stringify(['opus', { label: 'no id here' }, { id: 'claude-fable-5' }, 123])
    );
    const models = await getClaudeModels();
    expect(models).toEqual([...DEFAULT_CLAUDE_MODELS, 'claude-fable-5']);
  });
});
