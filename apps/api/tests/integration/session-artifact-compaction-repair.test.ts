import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { Client } from 'pg';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { TEST_DATABASE_URL } from '../setup';
import { ARTIFACT_CONTINUATION } from '../fixtures/claude-artifact-continuation';

process.env.DATABASE_URL = TEST_DATABASE_URL;
vi.mock('../../src/services/summary-embeddings', () => ({reconcileSessionDocsInBackground: vi.fn()}));
import { SESSION_PATHS, syncOneSessionFile } from '../../src/services/session-sync';
import { MESSAGES_SINCE_COMPACTION_SQL } from '../../src/services/session-metrics';

const ids = [randomUUID(), randomUUID()];
let client: Client;
let directory: string;
const originalBase = SESSION_PATHS['claude-code'].basePath;

beforeAll(async () => {
  client = new Client({connectionString: TEST_DATABASE_URL});
  await client.connect();
  directory = mkdtempSync(join(tmpdir(), 'artifact-compaction-repair-'));
  SESSION_PATHS['claude-code'].basePath = directory;
});
afterAll(async () => {
  SESSION_PATHS['claude-code'].basePath = originalBase;
  await client.query('DELETE FROM sessions WHERE id=ANY($1::text[])', [ids]);
  await client.end();
  rmSync(directory, {recursive:true,force:true});
});

it('invalidates only affected sessions and rebuilds historical compactions from an unchanged transcript', async () => {
  const project = join(directory, 'project');
  mkdirSync(project);
  const file = join(project, `${ids[0]}.jsonl`);
  const messages = ['earlier', ARTIFACT_CONTINUATION, 'middle', ARTIFACT_CONTINUATION, 'after'];
  writeFileSync(file, messages.map((content, i) => JSON.stringify({
    type: i % 2 === 0 && i > 0 ? 'assistant' : 'user',
    timestamp: `2026-11-18T14:0${i}:00.000Z`,
    message: {role:i % 2 === 0 && i > 0 ? 'assistant' : 'user', content},
  })).join('\n') + '\n');
  const size = statSync(file).size;
  const assistant = (await client.query("SELECT id FROM assistants WHERE handle='claude-code'")).rows[0].id;
  await client.query(`INSERT INTO sessions
    (id,assistant_id,file_path,file_size,synced_bytes,chunk_boundary_offset,message_count,context_tool_result_chars)
    VALUES ($1,$3,$4,$5,$5,0,5,9999), ($2,$3,'/tmp/unaffected.jsonl',100,100,0,1,0)`,
  [ids[0],ids[1],assistant,file,size]);
  await client.query(`INSERT INTO session_chunks(session_id,chunk_index,content,message_count)
    VALUES($1,0,$3,5),($2,0,'User: ordinary conversation',1)`,
  [ids[0],ids[1],messages.map((content,i) => `${i % 2 === 0 && i > 0 ? 'Assistant' : 'User'}: ${content}`).join('\n\n')]);

  const migration = readFileSync(join(__dirname, '../../db/migrate/migrations/20261118150000_reparse_artifact_prefixed_compactions.sql'), 'utf8')
    .split('-- DOWN')[0].replace('-- UP','');
  expect((await client.query(migration)).rowCount).toBe(1);
  expect((await client.query(migration)).rowCount).toBe(0);
  expect((await client.query('SELECT file_size,synced_bytes,chunk_boundary_offset FROM sessions WHERE id=$1', [ids[0]])).rows[0])
    .toMatchObject({file_size:'0',synced_bytes:null,chunk_boundary_offset:null});
  expect(Number((await client.query('SELECT file_size FROM sessions WHERE id=$1',[ids[1]])).rows[0].file_size)).toBe(100);

  expect((await syncOneSessionFile(file, new Map()))?.skipped).toBe(false);
  const compactions = (await client.query('SELECT event_at FROM session_compactions WHERE session_id=$1 ORDER BY chunk_index', [ids[0]])).rows;
  expect(compactions.map(row => row.event_at.toISOString())).toEqual(['2026-11-18T14:01:00.000Z','2026-11-18T14:03:00.000Z']);
  const repaired = (await client.query(`SELECT context_prose_chars,context_tool_result_chars,
    ${MESSAGES_SINCE_COMPACTION_SQL} AS since_compact FROM sessions s WHERE id=$1`, [ids[0]])).rows[0];
  expect(Number(repaired.context_prose_chars)).toBe(ARTIFACT_CONTINUATION.length + 'after'.length);
  expect(Number(repaired.context_tool_result_chars)).toBe(0);
  expect(repaired.since_compact).toBe(1);
  expect((await syncOneSessionFile(file, new Map()))?.skipped).toBe(true);
});
