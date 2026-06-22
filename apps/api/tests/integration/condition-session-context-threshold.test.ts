import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Client } from 'pg';
import crypto from 'node:crypto';
import { setupTestDb, TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import { sessionContextThresholdEvaluator } from '../../src/services/task-runner/conditions/session-context-threshold';

// session_context_threshold (auto-summarize v2, Phase 1) evaluator.
// Verifies the advisory level gate + cycle-identity dedupe key. Each test scopes
// to a specific session so the all-active default never picks up another suite's
// rows.

describe('session_context_threshold evaluator', () => {
  let client: Client;
  let assistantId: string;
  let jobTypeId: number;
  const sessionUuids: string[] = [];

  const THRESHOLD = 650000;

  async function newSession(label: string, contextTokens: number | null, status = 'active'): Promise<{ dbId: string; fileUuid: string }> {
    const fileUuid = crypto.randomUUID();
    sessionUuids.push(fileUuid);
    const res = await client.query<{ id: string }>(
      `INSERT INTO sessions (session_id, assistant_id, file_path, status, context_window_tokens)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [fileUuid, assistantId, `/tmp/test-ctx-threshold-${label}-${fileUuid}.jsonl`, status, contextTokens]
    );
    return { dbId: res.rows[0].id, fileUuid };
  }

  /** Land a current summary covering `chunkCount` chunks (NULL allowed for the
   *  legacy pre-Phase-0 case). `createdAt` overrides the snapshot timestamp for
   *  time-based fallback tests. */
  async function setCurrentSummary(sessionDbId: string, chunkCount: number | null, createdAt?: string): Promise<string> {
    const job = await client.query<{ id: string }>(
      `INSERT INTO kdag.jobs (job_type_id, assistant_id, requested_by) VALUES ($1, $2, 'test') RETURNING id`,
      [jobTypeId, assistantId]
    );
    const run = await client.query<{ id: string }>(
      `INSERT INTO kdag.job_runs (job_id, status, model) VALUES ($1, 'completed', 'test-model') RETURNING id`,
      [job.rows[0].id]
    );
    const snap = await client.query<{ id: string }>(
      `INSERT INTO session_summary_snapshots (session_id, job_run_id, content, chunk_count, created_at)
       VALUES ($1, $2, 'summary', $3, COALESCE($4::timestamptz, NOW())) RETURNING id`,
      [sessionDbId, run.rows[0].id, chunkCount, createdAt ?? null]
    );
    await client.query(
      `INSERT INTO session_summaries (session_id, current_snapshot_id, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (session_id) DO UPDATE SET current_snapshot_id = EXCLUDED.current_snapshot_id`,
      [sessionDbId, snap.rows[0].id]
    );
    return snap.rows[0].id;
  }

  /** Record a /compact at the given chunk index. `eventAt` overrides the event
   *  timestamp (NULL allowed) for the legacy time-based fallback tests. */
  async function addCompaction(sessionDbId: string, chunkIndex: number, eventAt?: string | null): Promise<void> {
    await client.query(
      `INSERT INTO session_compactions (session_id, chunk_index, kind, content, event_at)
       VALUES ($1, $2, 'continuation', 'continued compaction marker', $3::timestamptz)`,
      [sessionDbId, chunkIndex, eventAt === undefined ? new Date().toISOString() : eventAt]
    );
  }

  /** Land an in-flight (pending) summary run for the session. */
  async function addPendingSummaryRun(sessionDbId: string): Promise<void> {
    const job = await client.query<{ id: string }>(
      `INSERT INTO kdag.jobs (job_type_id, assistant_id, requested_by) VALUES ($1, $2, 'test') RETURNING id`,
      [jobTypeId, assistantId]
    );
    await client.query(
      `INSERT INTO kdag.job_runs (job_id, status, model) VALUES ($1, 'pending', 'test-model')`,
      [job.rows[0].id]
    );
    // The in-flight guard counts session_summary jobs whose transcript input
    // refs this session.
    const it = await client.query<{ id: number }>("SELECT id FROM kdag.input_types WHERE key = 'transcript'");
    await client.query(
      `INSERT INTO kdag.job_inputs (job_id, input_type_id, content, ref_type, ref_id)
       VALUES ($1, $2, 'transcript', 'session', $3)`,
      [job.rows[0].id, it.rows[0].id, sessionDbId]
    );
  }

  function configFor(fileUuid: string) {
    return { scope: 'session' as const, session_id: fileUuid, threshold_tokens: THRESHOLD };
  }

  beforeAll(async () => {
    await setupTestDb();
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    const a = await client.query<{ id: string }>("SELECT id FROM assistants WHERE handle = 'claude-code'");
    assistantId = a.rows[0].id;
    const jt = await client.query<{ id: number }>("SELECT id FROM kdag.job_types WHERE key = 'session_summary'");
    jobTypeId = jt.rows[0].id;
  });

  afterAll(async () => {
    if (sessionUuids.length > 0) {
      await client.query('DELETE FROM sessions WHERE session_id = ANY($1::varchar[])', [sessionUuids]);
    }
    await client.end();
  });

  describe('validateConfig', () => {
    it('rejects a non-positive threshold_tokens', () => {
      expect(sessionContextThresholdEvaluator.validateConfig!({ threshold_tokens: 0 })).toMatch(/threshold_tokens/);
    });
    it('rejects scope=session without session_id', () => {
      expect(sessionContextThresholdEvaluator.validateConfig!({ scope: 'session' })).toMatch(/session_id/);
    });
    it('accepts a valid config (and empty config)', () => {
      expect(sessionContextThresholdEvaluator.validateConfig!({})).toBeNull();
      expect(sessionContextThresholdEvaluator.validateConfig!({ scope: 'all-active', threshold_tokens: 650000 })).toBeNull();
    });
  });

  it('matches a session over threshold with no current summary (first crossing)', async () => {
    const { dbId, fileUuid } = await newSession('first-crossing', 700000);
    const matches = await sessionContextThresholdEvaluator.evaluate(configFor(fileUuid));
    expect(matches).toHaveLength(1);
    // 700000 tokens, threshold 650000, step fraction 0.25 → band = 162500;
    // (700000-650000)/162500 = 0.3 → step 0.
    expect(matches[0].dedupeKey).toBe(`session:${dbId}:summary:none:compaction:none:threshold:${THRESHOLD}:step:0`);
    expect(matches[0].notification).toBeDefined();
    expect(matches[0].notification!.contextWindowTokens).toBe(700000);
    expect(matches[0].notification!.thresholdTokens).toBe(THRESHOLD);
    expect(matches[0].notification!.sessionFileUuid).toBe(fileUuid);
  });

  it('changing the threshold re-arms: a different threshold yields a different dedupe key', async () => {
    // Same session/cycle, two thresholds it exceeds. The dedupe key must differ
    // so raising the threshold and crossing the new one is not swallowed by the
    // prior cycle's fire (the bug Roger hit at 512k → 548k).
    const { dbId, fileUuid } = await newSession('threshold-rearm', 700000);
    const at650 = await sessionContextThresholdEvaluator.evaluate(
      { scope: 'session', session_id: fileUuid, threshold_tokens: 650000 }
    );
    const at680 = await sessionContextThresholdEvaluator.evaluate(
      { scope: 'session', session_id: fileUuid, threshold_tokens: 680000 }
    );
    expect(at650).toHaveLength(1);
    expect(at680).toHaveLength(1);
    expect(at650[0].dedupeKey).toBe(`session:${dbId}:summary:none:compaction:none:threshold:650000:step:0`);
    expect(at680[0].dedupeKey).toBe(`session:${dbId}:summary:none:compaction:none:threshold:680000:step:0`);
    expect(at650[0].dedupeKey).not.toBe(at680[0].dedupeKey);
  });

  it('regrowth re-reminder: the step in the dedupe key advances every +fraction of threshold', async () => {
    // threshold 650000, fraction 0.25 → band = 162500.
    // step 0: [650000, 812500)  step 1: [812500, 975000)  step 2: [975000, ...)
    const cfg = (fileUuid: string) => ({
      scope: 'session' as const, session_id: fileUuid, threshold_tokens: 650000, regrowth_step_fraction: 0.25,
    });
    const justOver = await newSession('regrowth-step0', 700000);
    const oneBand = await newSession('regrowth-step1', 820000);  // +170k → step 1
    const twoBands = await newSession('regrowth-step2', 980000); // +330k → step 2

    const m0 = await sessionContextThresholdEvaluator.evaluate(cfg(justOver.fileUuid));
    const m1 = await sessionContextThresholdEvaluator.evaluate(cfg(oneBand.fileUuid));
    const m2 = await sessionContextThresholdEvaluator.evaluate(cfg(twoBands.fileUuid));

    expect(m0[0].dedupeKey.endsWith(':step:0')).toBe(true);
    expect(m1[0].dedupeKey.endsWith(':step:1')).toBe(true);
    expect(m2[0].dedupeKey.endsWith(':step:2')).toBe(true);
    // Distinct keys → each band is a fresh alert.
    expect(new Set([m0[0].dedupeKey, m1[0].dedupeKey, m2[0].dedupeKey]).size).toBe(3);
  });

  it('regrowth_step_fraction: 0 disables the re-reminder (step always 0)', async () => {
    const { fileUuid } = await newSession('regrowth-disabled', 980000); // well past threshold
    const matches = await sessionContextThresholdEvaluator.evaluate(
      { scope: 'session', session_id: fileUuid, threshold_tokens: 650000, regrowth_step_fraction: 0 }
    );
    expect(matches).toHaveLength(1);
    expect(matches[0].dedupeKey.endsWith(':step:0')).toBe(true);
  });

  it('does not match a session below threshold', async () => {
    const { fileUuid } = await newSession('below', 100000);
    const matches = await sessionContextThresholdEvaluator.evaluate(configFor(fileUuid));
    expect(matches).toHaveLength(0);
  });

  it('does not match a session already summarized this cycle (no later compaction)', async () => {
    const { dbId, fileUuid } = await newSession('summarized', 700000);
    await setCurrentSummary(dbId, 40); // summary covers up to chunk 40
    // No compaction after the summary → existing summary is the compact cue.
    const matches = await sessionContextThresholdEvaluator.evaluate(configFor(fileUuid));
    expect(matches).toHaveLength(0);
  });

  it('matches again after a /compact regrows past threshold (fresh cycle)', async () => {
    const { dbId, fileUuid } = await newSession('regrowth', 700000);
    await setCurrentSummary(dbId, 40);
    // A /compact landed at chunk 40 (>= summary boundary) → fresh cycle.
    await addCompaction(dbId, 40);
    const matches = await sessionContextThresholdEvaluator.evaluate(configFor(fileUuid));
    expect(matches).toHaveLength(1);
    // dedupe key now carries the compaction index, distinct from first-crossing.
    expect(matches[0].dedupeKey).toBe(`session:${dbId}:summary:${(await currentSummaryId(dbId))}:compaction:40:threshold:${THRESHOLD}:step:0`);
  });

  it('does not match when the latest compaction predates the summary boundary', async () => {
    const { dbId, fileUuid } = await newSession('old-compaction', 700000);
    // Compaction at chunk 10, then a summary that covers up to chunk 50.
    await addCompaction(dbId, 10);
    await setCurrentSummary(dbId, 50);
    const matches = await sessionContextThresholdEvaluator.evaluate(configFor(fileUuid));
    expect(matches).toHaveLength(0);
  });

  describe('legacy NULL chunk_count fallback (P3 — kirby)', () => {
    it('re-arms when the latest compaction event_at is at/after the summary created_at', async () => {
      const { dbId, fileUuid } = await newSession('null-cc-fresh', 700000);
      // Summary created an hour ago, with NULL chunk_count (pre-Phase-0).
      const summaryAt = new Date(Date.now() - 3600_000).toISOString();
      await setCurrentSummary(dbId, null, summaryAt);
      // Compaction AFTER the summary → fresh cycle by time.
      await addCompaction(dbId, 5, new Date().toISOString());
      const matches = await sessionContextThresholdEvaluator.evaluate(configFor(fileUuid));
      expect(matches).toHaveLength(1);
    });

    it('does NOT re-arm when the compaction predates the summary (NULL chunk_count)', async () => {
      const { dbId, fileUuid } = await newSession('null-cc-old', 700000);
      // Compaction an hour ago, summary now → not a fresh cycle.
      await addCompaction(dbId, 5, new Date(Date.now() - 3600_000).toISOString());
      await setCurrentSummary(dbId, null, new Date().toISOString());
      const matches = await sessionContextThresholdEvaluator.evaluate(configFor(fileUuid));
      expect(matches).toHaveLength(0);
    });

    it('does NOT re-arm when chunk_count is NULL and the compaction has no event_at (cannot prove fresh)', async () => {
      const { dbId, fileUuid } = await newSession('null-cc-null-event', 700000);
      await setCurrentSummary(dbId, null, new Date(Date.now() - 3600_000).toISOString());
      // event_at NULL → cannot prove a fresh cycle → no advisory.
      await addCompaction(dbId, 5, null);
      const matches = await sessionContextThresholdEvaluator.evaluate(configFor(fileUuid));
      expect(matches).toHaveLength(0);
    });
  });

  it('does not match while a summary job is in flight', async () => {
    const { dbId, fileUuid } = await newSession('in-flight', 700000);
    await addPendingSummaryRun(dbId);
    const matches = await sessionContextThresholdEvaluator.evaluate(configFor(fileUuid));
    expect(matches).toHaveLength(0);
  });

  it('does not match an inactive session', async () => {
    const { fileUuid } = await newSession('inactive', 700000, 'inactive');
    const matches = await sessionContextThresholdEvaluator.evaluate(configFor(fileUuid));
    expect(matches).toHaveLength(0);
  });

  async function currentSummaryId(sessionDbId: string): Promise<string> {
    const row = await client.query<{ current_snapshot_id: string }>(
      `SELECT current_snapshot_id FROM session_summaries WHERE session_id = $1`,
      [sessionDbId]
    );
    return row.rows[0].current_snapshot_id;
  }
});
