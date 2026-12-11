import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Client } from 'pg';
import { TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

// Reconcile is fire-and-forget; stub it so the embed sidecar is never touched.
vi.mock('../../src/services/summary-embeddings', () => ({
  reconcileSessionDocsInBackground: () => {},
}));

import {
  syncOneSessionFile,
  parseClaudeSession,
  buildFullChunkPlan,
  chunkMessages,
} from '../../src/services/session-sync';

// Fixtures must live under the real Claude base path because syncOneSessionFile
// resolves the owning assistant from the file path prefix. We use a clearly-named
// throwaway project dir and remove it in afterAll.
const CLAUDE_BASE = path.join(os.homedir(), '.claude', 'projects');
const PROJECT_DIR = path.join(CLAUDE_BASE, '-khef-tail-parse-test');
const SESSION_UUID = 'ta110000-1111-2222-3333-444455556666';
const FILE_PATH = path.join(PROJECT_DIR, `${SESSION_UUID}.jsonl`);

// A ~1500-char assistant turn with a controllable input-token usage payload —
// large enough that each turn lands roughly one-per-chunk (CHUNK_TARGET_SIZE=2000).
function assistantLine(i: number, inputTokens: number): string {
  return JSON.stringify({
    type: 'assistant',
    timestamp: `2026-07-22T00:00:${String(i % 60).padStart(2, '0')}.000Z`,
    message: {
      role: 'assistant',
      model: 'claude-test',
      usage: { input_tokens: inputTokens, output_tokens: 10 },
      content: [{ type: 'text', text: `turn-${i} ` + 'x'.repeat(1500) }],
    },
  });
}

function userLine(text: string): string {
  return JSON.stringify({
    type: 'user',
    timestamp: '2026-07-22T00:00:00.000Z',
    message: { role: 'user', content: text },
  });
}

/**
 * Write records with a trailing newline after EACH record, matching how real
 * Claude/Codex JSONL files are appended (`fs.appendFileSync(record + '\n')`).
 * This is essential for the tail-sync tests: because each record is terminated,
 * growing the file never shifts the byte position of existing records, so the
 * persisted synced_bytes / chunk_boundary_offset stay valid across syncs. A
 * `join('\n')` (no trailing newline) would shift the last record's byte range by
 * one when the file grows, which no real append ever does.
 */
function writeFile(lines: string[]) {
  fs.writeFileSync(FILE_PATH, lines.map((l) => l + '\n').join(''), 'utf8');
}

async function emptyProjectMap() {
  return new Map<string, string>();
}

describe('session tail parse (DBG-002 Phase 2)', () => {
  let client: Client;

  beforeAll(async () => {
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    fs.mkdirSync(PROJECT_DIR, { recursive: true });
  });

  afterAll(async () => {
    await client.query('DELETE FROM sessions WHERE id = $1', [SESSION_UUID]);
    await client.end();
    fs.rmSync(PROJECT_DIR, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await client.query('DELETE FROM sessions WHERE id = $1', [SESSION_UUID]);
  });

  async function storedChunks() {
    const r = await client.query<{ chunk_index: number; content: string }>(
      `SELECT sc.chunk_index, sc.content
         FROM session_chunks sc JOIN sessions s ON s.id = sc.session_id
        WHERE s.id = $1 ORDER BY sc.chunk_index`,
      [SESSION_UUID]
    );
    return r.rows.map((x) => ({ chunk_index: Number(x.chunk_index), content: x.content }));
  }

  async function sessionRow() {
    const r = await client.query(
      `SELECT message_count, total_input_tokens, file_size, synced_bytes, chunk_boundary_offset
         FROM sessions WHERE id = $1`,
      [SESSION_UUID]
    );
    return r.rows[0];
  }

  it('backfills unchanged files after an old API synced them without model settings', async () => {
    const turn = JSON.parse(assistantLine(0,100));
    turn.effort = 'medium';
    writeFile([JSON.stringify(turn)]);
    await syncOneSessionFile(FILE_PATH,await emptyProjectMap());
    await client.query('UPDATE sessions SET current_model=NULL, reasoning_effort=NULL, model_settings_synced=false WHERE id=$1',[SESSION_UUID]);
    const refreshed = await syncOneSessionFile(FILE_PATH,await emptyProjectMap());
    expect(refreshed.skipped).toBe(false);
    expect((await client.query('SELECT current_model,reasoning_effort,model_settings_synced FROM sessions WHERE id=$1',[SESSION_UUID])).rows[0]).toEqual({current_model:'claude-test',reasoning_effort:'medium',model_settings_synced:true});
    expect((await syncOneSessionFile(FILE_PATH,await emptyProjectMap())).skipped).toBe(true);
  });

  it('tail sync produces session_chunks identical to a full parse of the same file', async () => {
    const base = Array.from({ length: 8 }, (_, i) => assistantLine(i, 100));
    writeFile(base);
    const first = await syncOneSessionFile(FILE_PATH, await emptyProjectMap());
    expect(first?.skipped).toBe(false);
    expect(first?.isNew).toBe(true);

    // Append 3 more turns and re-sync (this should take the tail path).
    const grown = [...base, ...Array.from({ length: 3 }, (_, i) => assistantLine(8 + i, 100))];
    writeFile(grown);
    const second = await syncOneSessionFile(FILE_PATH, await emptyProjectMap());
    expect(second?.skipped).toBe(false);
    expect(second?.isNew).toBe(false);

    const afterTail = await storedChunks();

    // Ground truth: a fresh full parse + chunk of the final file.
    const fullParsed = await parseClaudeSession(FILE_PATH);
    const fullChunks = chunkMessages(fullParsed.messages).map((c) => ({
      chunk_index: c.chunkIndex,
      content: c.content,
    }));

    expect(afterTail).toEqual(fullChunks);
  });

  it('token totals after two consecutive tail syncs equal a fresh full parse (no double-count)', async () => {
    const base = Array.from({ length: 6 }, (_, i) => assistantLine(i, 100));
    writeFile(base);
    await syncOneSessionFile(FILE_PATH, await emptyProjectMap());

    // Tail sync #1: +2 turns, 100 tokens each.
    writeFile([...base, assistantLine(6, 100), assistantLine(7, 100)]);
    await syncOneSessionFile(FILE_PATH, await emptyProjectMap());

    // Tail sync #2: +2 more turns.
    const final = [...base, assistantLine(6, 100), assistantLine(7, 100), assistantLine(8, 100), assistantLine(9, 100)];
    writeFile(final);
    await syncOneSessionFile(FILE_PATH, await emptyProjectMap());

    const row = await sessionRow();

    // Ground truth: full parse of the final file.
    const full = await parseClaudeSession(FILE_PATH);
    expect(Number(row.total_input_tokens)).toBe(full.usage.totalInputTokens);
    // 10 assistant turns × 100 input tokens.
    expect(Number(row.total_input_tokens)).toBe(1000);
    expect(Number(row.message_count)).toBe(full.messages.length);
  });

  it('counts a mid-append record exactly once across the interrupted and completing syncs', async () => {
    // Sync 1 catches the file with a complete prefix plus a trailing PARTIAL
    // record (no terminating newline) — the half-written turn 6. The partial
    // fails JSON.parse and is uncounted; synced_bytes must land on the last clean
    // record boundary (turn 5's newline), NOT at EOF mid-record.
    const base = Array.from({ length: 6 }, (_, i) => assistantLine(i, 100)); // turns 0..5
    // A genuinely half-written record: the JSON is truncated mid-object, so it
    // fails JSON.parse (an fsync landing between an append's write and its newline).
    const partial = assistantLine(6, 100).slice(0, 40);
    fs.writeFileSync(FILE_PATH, base.map((l) => l + '\n').join('') + partial, 'utf8');
    await syncOneSessionFile(FILE_PATH, await emptyProjectMap());

    let row = await sessionRow();
    // Only the 6 clean turns counted; the truncated turn 6 is excluded.
    expect(Number(row.total_input_tokens)).toBe(600);
    // Watermark sits before the partial record, not at EOF.
    expect(Number(row.synced_bytes)).toBeLessThan(fs.statSync(FILE_PATH).size);

    // Sync 2: the partial record is now completed (gets its newline) and one more
    // turn is appended. Because the gate is endOffset > synced_bytes, the
    // now-complete turn 6 ends past the old watermark → counted exactly once.
    writeFile([...base, assistantLine(6, 100), assistantLine(7, 100)]); // turns 0..7, all terminated
    await syncOneSessionFile(FILE_PATH, await emptyProjectMap());

    row = await sessionRow();
    const full = await parseClaudeSession(FILE_PATH);
    // 8 turns × 100 — turn 6 counted once, not zero (N1) and not twice (N2).
    expect(Number(row.total_input_tokens)).toBe(800);
    expect(Number(row.total_input_tokens)).toBe(full.usage.totalInputTokens);
  });

  it('persists synced_bytes and a chunk_boundary_offset after a full sync', async () => {
    writeFile(Array.from({ length: 5 }, (_, i) => assistantLine(i, 50)));
    await syncOneSessionFile(FILE_PATH, await emptyProjectMap());
    const row = await sessionRow();
    expect(Number(row.synced_bytes)).toBe(fs.statSync(FILE_PATH).size);
    expect(row.chunk_boundary_offset).not.toBeNull();
    expect(Number(row.chunk_boundary_offset)).toBeGreaterThanOrEqual(0);
  });

  it('a file with permanent trailing garbage records file_size=EOF (skip gate) but a smaller watermark, and does not re-sync', async () => {
    // A crashed session leaves a truncated final record that never parses.
    const base = Array.from({ length: 5 }, (_, i) => assistantLine(i, 100));
    const garbage = assistantLine(5, 100).slice(0, 30); // permanently invalid JSON
    fs.writeFileSync(FILE_PATH, base.map((l) => l + '\n').join('') + garbage, 'utf8');

    const first = await syncOneSessionFile(FILE_PATH, await emptyProjectMap());
    expect(first?.skipped).toBe(false);

    const row = await sessionRow();
    const eof = fs.statSync(FILE_PATH).size;
    // file_size tracks true EOF so the skip gate can match on an unchanged file...
    expect(Number(row.file_size)).toBe(eof);
    // ...while the usage watermark stops before the unparseable trailing garbage.
    expect(Number(row.synced_bytes)).toBeLessThan(eof);

    // Re-syncing the UNCHANGED garbage file must skip (no busy loop) — this is the
    // regression: with file_size == watermark it would never match stat.size.
    const second = await syncOneSessionFile(FILE_PATH, await emptyProjectMap());
    expect(second?.skipped).toBe(true);
  });

  it('a shrunk (rewritten) file falls back to a full parse and matches ground truth', async () => {
    const base = Array.from({ length: 10 }, (_, i) => assistantLine(i, 100));
    writeFile(base);
    await syncOneSessionFile(FILE_PATH, await emptyProjectMap());

    // Rewrite the file smaller (truncation / compaction rewrite).
    const shrunk = Array.from({ length: 3 }, (_, i) => assistantLine(i, 100));
    writeFile(shrunk);
    const res = await syncOneSessionFile(FILE_PATH, await emptyProjectMap());
    expect(res?.skipped).toBe(false);

    const after = await storedChunks();
    const fullParsed = await parseClaudeSession(FILE_PATH);
    const fullChunks = chunkMessages(fullParsed.messages).map((c) => ({
      chunk_index: c.chunkIndex,
      content: c.content,
    }));
    expect(after).toEqual(fullChunks);
  });

  it('an old compaction row survives a tail sync (Phase 1 prune must be tail-scoped)', async () => {
    // First record carries a /compact continuation marker → compaction at chunk 0.
    const base = [
      userLine('This session is being continued from a previous conversation. ' + 'a'.repeat(1500)),
      assistantLine(1, 100),
      assistantLine(2, 100),
      assistantLine(3, 100),
    ];
    writeFile(base);
    await syncOneSessionFile(FILE_PATH, await emptyProjectMap());

    let comps = await client.query(
      `SELECT sc.chunk_index FROM session_compactions sc JOIN sessions s ON s.id = sc.session_id
        WHERE s.id = $1 ORDER BY sc.chunk_index`,
      [SESSION_UUID]
    );
    expect(comps.rows.map((r) => Number(r.chunk_index))).toContain(0);

    // Append plain turns (no new marker) and re-sync via the tail path.
    writeFile([...base, assistantLine(4, 100), assistantLine(5, 100)]);
    await syncOneSessionFile(FILE_PATH, await emptyProjectMap());

    comps = await client.query(
      `SELECT sc.chunk_index FROM session_compactions sc JOIN sessions s ON s.id = sc.session_id
        WHERE s.id = $1 ORDER BY sc.chunk_index`,
      [SESSION_UUID]
    );
    // The old chunk-0 compaction must still be present — the tail-scoped prune
    // must not delete pre-tail compaction rows.
    expect(comps.rows.map((r) => Number(r.chunk_index))).toContain(0);
  });
});
