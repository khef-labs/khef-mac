import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Client, PoolClient } from 'pg';
import { randomUUID, createHash } from 'crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { TEST_DATABASE_URL } from '../setup';
import { syncAssistantPromptCopies } from '../../src/services/assistant-prompt-sync';
import { syncAssistantCatalog } from '../../scripts/sync-assistant-catalog';

const schema = `prompt_sync_${randomUUID().replaceAll('-', '')}`;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const raw = '---\nname: widget\ndescription: current\n---\nnew content\n';

describe('assistant file catalog reconciliation', () => {
  let client: Client;
  let second: Client;
  let directory: string;
  let file: string;

  beforeAll(async () => {
    client = new Client({ connectionString: TEST_DATABASE_URL });
    second = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    await second.connect();
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET search_path TO ${schema}`);
    await second.query(`SET search_path TO ${schema}`);
    await client.query(`
      CREATE TABLE assistants (id text PRIMARY KEY, handle text);
      CREATE TABLE prompts (id text PRIMARY KEY, content text, title text, description text,
        updated_at timestamptz DEFAULT '2000-01-01');
      CREATE TABLE assistant_prompts (prompt_id text, assistant_id text, source_path text,
        prompt_type text, file_hash text, updated_at timestamptz DEFAULT '2000-01-01',
        PRIMARY KEY(prompt_id, assistant_id));
      CREATE TABLE prompt_snapshots (prompt_id text, snapshot_number int, content text,
        content_hash text, source text, UNIQUE(prompt_id, snapshot_number));
      INSERT INTO assistants VALUES ('claude', 'claude-code'), ('codex', 'codex-cli');
    `);
    directory = mkdtempSync(join(tmpdir(), 'assistant-prompt-sync-'));
    file = join(directory, 'widget.md');
  });

  afterAll(async () => {
    await second?.end();
    if (client) {
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await client.end();
    }
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await client.query('TRUNCATE prompts, assistant_prompts, prompt_snapshots');
    await client.query(`INSERT INTO prompts VALUES ('one', 'old', 'widget', 'previous', '2000-01-01')`);
    await client.query(`INSERT INTO assistant_prompts
      (prompt_id, assistant_id, source_path, prompt_type, file_hash)
      VALUES ('one', 'claude', $1, 'command', 'old-hash')`, [file]);
    writeFileSync(file, raw);
  });

  const sync = (connection = client, paths = [file]) =>
    syncAssistantPromptCopies('claude-code', paths, connection as unknown as PoolClient);

  it('repairs a stale DB copy even if the installed file needed no write', async () => {
    expect(await sync()).toEqual([{ id: 'one', action: 'updated' }]);
    expect((await client.query('SELECT content, title, description FROM prompts')).rows[0])
      .toEqual({ content: 'new content', title: 'widget', description: 'current' });
    expect((await client.query('SELECT * FROM prompt_snapshots')).rows).toEqual([{
      prompt_id: 'one', snapshot_number: 1, content: 'old', content_hash: digest('old'), source: 'pre-sync',
    }]);
    expect((await client.query('SELECT file_hash FROM assistant_prompts')).rows[0].file_hash).toBe(digest(raw));
  });

  it('leaves identical records and their timestamps untouched on repeat sync', async () => {
    await sync();
    const before = (await client.query(`SELECT p.updated_at AS prompt_time, ap.updated_at AS link_time
      FROM prompts p JOIN assistant_prompts ap ON ap.prompt_id=p.id`)).rows[0];
    expect(await sync()).toEqual([{ id: 'one', action: 'unchanged' }]);
    expect((await client.query(`SELECT p.updated_at AS prompt_time, ap.updated_at AS link_time
      FROM prompts p JOIN assistant_prompts ap ON ap.prompt_id=p.id`)).rows[0]).toEqual(before);
    expect((await client.query('SELECT COUNT(*)::int AS n FROM prompt_snapshots')).rows[0].n).toBe(1);
  });

  it('updates metadata without adding a duplicate content snapshot', async () => {
    await sync();
    writeFileSync(file, raw.replace('description: current', 'description: revised'));
    expect(await sync()).toEqual([{ id: 'one', action: 'updated' }]);
    expect((await client.query('SELECT description FROM prompts')).rows[0].description).toBe('revised');
    expect((await client.query('SELECT COUNT(*)::int AS n FROM prompt_snapshots')).rows[0].n).toBe(1);
  });

  it('reconciles linked skills but skips unrelated paths and does not import new files', async () => {
    await client.query("UPDATE assistant_prompts SET prompt_type='skill'");
    const other = join(directory, 'personal.md');
    writeFileSync(other, 'unrelated');
    expect(await sync(client, [other])).toEqual([]);
    expect((await client.query('SELECT content FROM prompts')).rows[0].content).toBe('old');
    expect(await sync()).toEqual([{ id: 'one', action: 'updated' }]);
    expect((await client.query('SELECT COUNT(*)::int AS n FROM prompts')).rows[0].n).toBe(1);
  });

  it('serializes concurrent reconciliation without duplicate snapshots', async () => {
    await Promise.all([sync(), sync(second)]);
    expect((await client.query('SELECT snapshot_number, content FROM prompt_snapshots')).rows)
      .toEqual([{ snapshot_number: 1, content: 'old' }]);
  });

  it('rejects divergent shared files without oscillating content, hashes, or snapshots', async () => {
    const codexFile = join(directory, 'CODEX.md');
    writeFileSync(codexFile, raw.replace('new content', 'different Codex instructions'));
    await client.query(`INSERT INTO assistant_prompts
      (prompt_id, assistant_id, source_path, prompt_type, file_hash)
      VALUES ('one', 'codex', $1, 'skill', 'codex-old-hash')`, [codexFile]);
    for (let i = 0; i < 2; i++) {
      await expect(sync()).rejects.toThrow(/divergent linked files/);
      await expect(syncAssistantPromptCopies('codex-cli', [codexFile], client as unknown as PoolClient))
        .rejects.toThrow(/divergent linked files/);
    }
    expect((await client.query('SELECT content FROM prompts')).rows[0].content).toBe('old');
    expect((await client.query('SELECT COUNT(*)::int AS n FROM prompt_snapshots')).rows[0].n).toBe(0);
    expect((await client.query('SELECT file_hash FROM assistant_prompts ORDER BY assistant_id')).rows)
      .toEqual([{ file_hash: 'old-hash' }, { file_hash: 'codex-old-hash' }]);
  });

  it('allows shared identical files without adding a snapshot on each assistant pass', async () => {
    const codexFile = join(directory, 'identical.md');
    writeFileSync(codexFile, raw);
    await client.query(`INSERT INTO assistant_prompts
      (prompt_id, assistant_id, source_path, prompt_type, file_hash)
      VALUES ('one', 'codex', $1, 'skill', 'codex-old-hash')`, [codexFile]);
    await sync();
    await syncAssistantPromptCopies('codex-cli', [codexFile], client as unknown as PoolClient);
    await sync();
    expect((await client.query('SELECT COUNT(*)::int AS n FROM prompt_snapshots')).rows[0].n).toBe(1);
  });

  it('installs both assistants before reconciling a common-source revision', async () => {
    const codexFile = join(directory, 'common-source.md');
    writeFileSync(file, raw.replace('new content', 'old'));
    writeFileSync(codexFile, raw.replace('new content', 'old'));
    await client.query(`INSERT INTO assistant_prompts
      (prompt_id, assistant_id, source_path, prompt_type, file_hash)
      VALUES ('one', 'codex', $1, 'prompt', 'codex-old-hash')`, [codexFile]);
    const order: string[] = [];
    await syncAssistantCatalog(assistant => {
      order.push(`install ${assistant}`);
      const target = assistant === 'claude-code' ? file : codexFile;
      writeFileSync(target, raw);
      return [{ name: 'widget', file_path: target, action: 'updated' }];
    }, async (assistant, files) => {
      order.push(`reconcile ${assistant}`);
      return syncAssistantPromptCopies(assistant, files, client as unknown as PoolClient);
    });
    expect(order).toEqual([
      'install claude-code', 'install codex-cli',
      'reconcile claude-code', 'reconcile codex-cli',
    ]);
    expect((await client.query('SELECT content FROM prompts')).rows[0].content).toBe('new content');
    expect((await client.query('SELECT COUNT(*)::int AS n FROM prompt_snapshots')).rows[0].n).toBe(1);
  });

  it('reads the latest file after waiting for a newer revision to commit', async () => {
    const pid = (await second.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    await client.query('BEGIN');
    await client.query("SELECT id FROM prompts WHERE id='one' FOR UPDATE");
    const waiting = sync(second);
    // Observe the real lock wait, rather than relying on a timing-only sleep.
    let blocked = false;
    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        blocked = (await client.query(
          'SELECT EXISTS(SELECT 1 FROM pg_locks WHERE pid=$1 AND NOT granted) AS blocked', [pid],
        )).rows[0].blocked;
        if (blocked) break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(blocked).toBe(true);
      const newer = raw.replace('new content', 'newer revision');
      writeFileSync(file, newer);
      await client.query("UPDATE prompts SET content='newer revision', description='current' WHERE id='one'");
      await client.query("UPDATE assistant_prompts SET file_hash=$1 WHERE prompt_id='one'", [digest(newer)]);
    } finally {
      await client.query('COMMIT');
      await waiting;
    }
    expect((await client.query('SELECT content FROM prompts')).rows[0].content).toBe('newer revision');
    expect((await client.query('SELECT COUNT(*)::int AS n FROM prompt_snapshots')).rows[0].n).toBe(0);
  });

  it('rolls back a failed snapshot and retries a file already installed', async () => {
    await client.query("ALTER TABLE prompt_snapshots ADD CONSTRAINT reject_old CHECK (content <> 'old')");
    try {
      await expect(sync()).rejects.toThrow();
      expect((await client.query('SELECT content FROM prompts')).rows[0].content).toBe('old');
      expect((await client.query('SELECT file_hash FROM assistant_prompts')).rows[0].file_hash).toBe('old-hash');
    } finally {
      await client.query('ALTER TABLE prompt_snapshots DROP CONSTRAINT reject_old');
    }
    expect(await sync()).toEqual([{ id: 'one', action: 'updated' }]);
  });
});
