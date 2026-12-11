import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { Client } from 'pg';
import { TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

// Spy on the kvec reconcile so we can assert the gate: appends that don't change
// the compaction set must NOT trigger a reconcile.
const reconcileSpy = vi.fn();
vi.mock('../../src/services/summary-embeddings', () => ({
  reconcileSessionDocsInBackground: (id: string) => reconcileSpy(id),
}));

import {
  upsertSession,
  type ParsedMessage,
  type ParsedSession,
  type UsageStats,
} from '../../src/services/session-sync';

const SESSION_UUID = '00000000-0000-7000-8000-a1747fdfc76e';

// CHUNK_TARGET_SIZE is 2000 — a ~1500-char message reliably lands one message
// per chunk, so N messages ≈ N chunks. Vary the body by index so chunk hashes
// differ across indices.
function bigMessage(i: number): ParsedMessage {
  return { role: i % 2 === 0 ? 'user' : 'assistant', content: `msg-${i} ` + 'x'.repeat(1500) };
}

const usage: UsageStats = {
  model: 'claude-opus-4-8',
  totalInputTokens: 0,
  totalOutputTokens: 0,
  totalCacheCreationTokens: 0,
  totalCacheReadTokens: 0,
  contextWindowTokens: 0,
};

function parsedFor(messages: ParsedMessage[], fileSize: number): ParsedSession {
  return {
    sessionId: SESSION_UUID,
    messages,
    fileSize,
    filePath: '/tmp/diff-upsert-test.jsonl',
    usage,
  };
}

describe('upsertSession diff-aware chunk write (DBG-002)', () => {
  let client: Client;
  let assistantId: string;

  beforeAll(async () => {
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    const a = await client.query<{ id: string }>("SELECT id FROM assistants WHERE handle = 'claude-code'");
    assistantId = a.rows[0].id;
  });

  afterAll(async () => {
    await client.query('DELETE FROM sessions WHERE id = $1', [SESSION_UUID]);
    await client.end();
  });

  beforeEach(async () => {
    await client.query('DELETE FROM sessions WHERE id = $1', [SESSION_UUID]);
    reconcileSpy.mockClear();
  });

  async function chunkRows(sessionDbId: string) {
    const res = await client.query<{ chunk_index: number; ctid: string; content: string }>(
      'SELECT chunk_index, ctid::text AS ctid, content FROM session_chunks WHERE session_id = $1 ORDER BY chunk_index',
      [sessionDbId]
    );
    return res.rows;
  }

  async function sessionDbId(): Promise<string> {
    const r = await client.query<{ id: string }>(
      'SELECT id FROM sessions WHERE assistant_id = $1 AND id = $2',
      [assistantId, SESSION_UUID]
    );
    return r.rows[0].id;
  }

  it('appending one message rewrites only the trailing/new chunk rows, not the whole session', async () => {
    const base = Array.from({ length: 6 }, (_, i) => bigMessage(i));
    const first = await upsertSession(assistantId, parsedFor(base, 1000), null);
    expect(first.isNew).toBe(true);

    const id = await sessionDbId();
    const before = await chunkRows(id);
    expect(before.length).toBeGreaterThanOrEqual(6);
    const ctidByIndex = new Map(before.map((r) => [r.chunk_index, r.ctid]));

    // Append one message and re-upsert.
    const appended = [...base, bigMessage(6)];
    const second = await upsertSession(assistantId, parsedFor(appended, 2000), null);
    expect(second.isNew).toBe(false);

    const after = await chunkRows(id);
    // A new chunk appeared for the appended message.
    expect(after.length).toBe(before.length + 1);

    // Every pre-existing chunk except possibly the last kept its ctid (row was
    // not rewritten). Postgres assigns a new ctid on UPDATE/INSERT, so a stable
    // ctid proves the row was untouched.
    const lastOldIndex = before.length - 1;
    let unchanged = 0;
    for (const row of after) {
      const oldCtid = ctidByIndex.get(row.chunk_index);
      if (oldCtid === undefined) continue; // the brand-new chunk
      if (row.ctid === oldCtid) unchanged++;
    }
    // At least all but the trailing chunk must be untouched — far fewer than a
    // full rewrite (which would change every ctid).
    expect(unchanged).toBeGreaterThanOrEqual(lastOldIndex);
    // The written count reported by upsertSession is tiny, not the whole session.
    expect(second.chunksWritten).toBeLessThanOrEqual(2);
  });

  it('inserts all chunks correctly when the count spans multiple upsert batches (>500)', async () => {
    // 1200 messages ≈ 1200 chunks — spans the CHUNK_UPSERT_BATCH=500 boundary
    // three times, exercising the multi-row VALUES construction and param
    // indexing across batches. A brand-new session, so every chunk is an insert.
    const msgs = Array.from({ length: 1200 }, (_, i) => bigMessage(i));
    const res = await upsertSession(assistantId, parsedFor(msgs, 5000), null);
    expect(res.isNew).toBe(true);

    const id = await sessionDbId();
    const rows = await chunkRows(id);
    expect(rows.length).toBe(res.chunksCreated);
    expect(rows.length).toBeGreaterThan(1000);

    // Indices are contiguous 0..N-1 with no gaps or dupes across batch seams.
    const indices = rows.map((r) => r.chunk_index).sort((a, b) => a - b);
    expect(indices[0]).toBe(0);
    expect(indices[indices.length - 1]).toBe(rows.length - 1);
    for (let k = 0; k < indices.length; k++) expect(indices[k]).toBe(k);

    // Spot-check content integrity at and around a batch boundary (index 500).
    const at500 = rows.find((r) => r.chunk_index === 500)!;
    expect(at500.content).toContain('msg-');
  });

  it('does not fire the kvec reconcile when the compaction set is unchanged', async () => {
    // A session with a /compact continuation marker in chunk 0.
    const withMarker: ParsedMessage[] = [
      { role: 'user', content: 'This session is being continued from a previous conversation. ' + 'y'.repeat(1500) },
      bigMessage(1),
      bigMessage(2),
    ];
    await upsertSession(assistantId, parsedFor(withMarker, 1000), null);
    // First sync detected a new compaction → reconcile fires.
    expect(reconcileSpy).toHaveBeenCalledTimes(1);

    reconcileSpy.mockClear();

    // Append a message that does not add/remove any compaction marker.
    const appended = [...withMarker, bigMessage(3)];
    await upsertSession(assistantId, parsedFor(appended, 2000), null);
    // Compaction set unchanged → reconcile must NOT fire.
    expect(reconcileSpy).not.toHaveBeenCalled();
  });

  it('repairs existing compaction content when a parser correction changes it', async () => {
    const messages: ParsedMessage[] = [
      bigMessage(0),
      { role: 'assistant', content: '[Tool: context_compaction] Summary encrypted.' },
      { role: 'assistant', content: 'After compaction' },
    ];
    await upsertSession(assistantId, parsedFor(messages, 1000), null);
    const id = await sessionDbId();
    await client.query(
      `UPDATE session_compactions SET content = 'old surrounding chunk' WHERE session_id = $1`,
      [id]
    );
    reconcileSpy.mockClear();

    await upsertSession(assistantId, parsedFor(messages, 2000), null);

    const result = await client.query<{ content: string }>(
      'SELECT content FROM session_compactions WHERE session_id = $1', [id]
    );
    expect(result.rows).toEqual([{ content: 'Assistant: [Tool: context_compaction] Summary encrypted.' }]);
    expect(reconcileSpy).toHaveBeenCalledTimes(1);
  });

  it('preserves existing compaction rows and adds only new ones on append', async () => {
    const withMarker: ParsedMessage[] = [
      { role: 'user', content: 'This session is being continued from a previous conversation. ' + 'y'.repeat(1500) },
      bigMessage(1),
    ];
    await upsertSession(assistantId, parsedFor(withMarker, 1000), null);
    const id = await sessionDbId();

    const before = await client.query(
      'SELECT chunk_index, ctid::text AS ctid FROM session_compactions WHERE session_id = $1 ORDER BY chunk_index',
      [id]
    );
    expect(before.rows.length).toBe(1);
    const firstCtid = before.rows[0].ctid;

    // Append a second compaction marker further down.
    const appended: ParsedMessage[] = [
      ...withMarker,
      bigMessage(2),
      { role: 'assistant', content: '[Tool: context_compaction] wrapped up. ' + 'z'.repeat(1500) },
    ];
    await upsertSession(assistantId, parsedFor(appended, 2000), null);

    const after = await client.query(
      'SELECT chunk_index, ctid::text AS ctid FROM session_compactions WHERE session_id = $1 ORDER BY chunk_index',
      [id]
    );
    expect(after.rows.length).toBe(2);
    // The original compaction row was preserved (same ctid — not deleted/reinserted).
    expect(after.rows[0].ctid).toBe(firstCtid);
  });

  it('full-resync fallback: a shrunk file deletes chunks past the new range', async () => {
    const base = Array.from({ length: 8 }, (_, i) => bigMessage(i));
    await upsertSession(assistantId, parsedFor(base, 3000), null);
    const id = await sessionDbId();
    const before = await chunkRows(id);
    expect(before.length).toBeGreaterThanOrEqual(8);

    // Truncate to 3 messages (file shrank / was rewritten).
    const shrunk = base.slice(0, 3);
    await upsertSession(assistantId, parsedFor(shrunk, 500), null);

    const after = await chunkRows(id);
    expect(after.length).toBeLessThan(before.length);
    // No orphan chunk indices beyond the new count.
    const maxIndex = Math.max(...after.map((r) => r.chunk_index));
    expect(maxIndex).toBeLessThan(after.length);
  });

  it('keeps an event summary when its marker shifts chunk index, then removes it with the marker', async () => {
    const eventAt = new Date('2026-10-14T17:30:00.000Z');
    const marker = {
      role: 'user' as const,
      content: 'This session is being continued from a previous conversation.',
      timestamp: eventAt,
    };
    const stateA: ParsedMessage[] = [bigMessage(0), marker];
    await upsertSession(assistantId, parsedFor(stateA, 1000), null);
    const id = await sessionDbId();

    let rows = await client.query<{ chunk_index: number }>(
      'SELECT chunk_index FROM session_compactions WHERE session_id = $1 ORDER BY chunk_index',
      [id]
    );
    expect(rows.rows.map((r) => r.chunk_index)).toEqual([1]);
    await client.query(
      'INSERT INTO session_compaction_summaries (session_id, event_at, content) VALUES ($1, $2, $3)',
      [id, eventAt, 'Retained context']
    );

    // Growing the transcript moves the same event from chunk 1 to chunk 2.
    const stateB: ParsedMessage[] = [bigMessage(0), bigMessage(1), marker];
    await upsertSession(assistantId, parsedFor(stateB, 2000), null);

    rows = await client.query<{ chunk_index: number }>(
      'SELECT chunk_index FROM session_compactions WHERE session_id = $1 ORDER BY chunk_index',
      [id]
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0].chunk_index).toBe(2);
    let summaries = await client.query<{ content: string }>(
      'SELECT content FROM session_compaction_summaries WHERE session_id = $1', [id]
    );
    expect(summaries.rows).toEqual([{ content: 'Retained context' }]);

    await upsertSession(assistantId, parsedFor(stateB.slice(0, 2), 500), null);
    summaries = await client.query<{ content: string }>(
      'SELECT content FROM session_compaction_summaries WHERE session_id = $1', [id]
    );
    expect(summaries.rows).toHaveLength(0);
  });
});
