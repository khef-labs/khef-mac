import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { Client } from 'pg';
import { TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

// Same executor mock strategy as task-runner-triggers.test.ts: the ledger
// captures the eagerly-created kdag.jobs / kdag.job_runs rows; executeJob is a
// fire-and-forget no-op. The test DB is migration-only (no prompt seeds), so
// the consolidate definition's prompt lookup will miss and createAndRunKdag-
// JobFromRequest will reject with 500 — landing the trigger fire as
// failed_to_create. That's expected and matches the existing
// session_token_count tests; what matters is that processTriggers exercised
// registry lookup → match → fire claim → kdag_job_request merge → notify
// resolution → job request creation attempt with the per-match override.
vi.mock('../../src/services/kdag-executor', async () => {
  const actual = await vi.importActual<any>('../../src/services/kdag-executor');
  return {
    ...actual,
    executeJob: vi.fn(async (jobId: string) => `mock-completion-${jobId}`),
    hasPoolCapacity: () => true,
  };
});

import { processTriggers } from '../../src/services/task-runner/triggers';

async function consolidateDefinitionId(client: Client): Promise<string> {
  // Ensure the consolidate-session-summaries definition exists as an FK target.
  // The migration-only test DB doesn't seed the full definition catalog, but
  // the executor mock means we never actually run the definition's steps —
  // we only need a row to FK against from kdag.triggers.job_definition_id.
  const existing = await client.query<{ id: string }>(
    `SELECT id FROM kdag.job_definitions WHERE key = 'consolidate-session-summaries' LIMIT 1`
  );
  if (existing.rowCount! > 0) return existing.rows[0].id;

  const created = await client.query<{ id: string }>(
    `INSERT INTO kdag.job_definitions (key, name, description, is_system)
     VALUES ('consolidate-session-summaries', 'Consolidate Session Summaries',
             'Test stub: real definition seed not present in migration-only test DB', true)
     RETURNING id`
  );
  return created.rows[0].id;
}

async function insertAutoConsolidateTrigger(
  client: Client,
  opts: { thresholdCount: number; debounceSeconds?: number; notifySelf?: boolean } = { thresholdCount: 5 }
): Promise<string> {
  const defId = await consolidateDefinitionId(client);
  const request: Record<string, unknown> = {
    job_type: 'session_summary',
    mode: 'consolidate',
  };
  if (opts.notifySelf !== false) request.notify_session_id = 'self';

  const res = await client.query<{ id: string }>(
    `INSERT INTO kdag.triggers
       (name, key, condition_type, condition_config, debounce_seconds,
        job_definition_id, kdag_job_request, enabled, notify_on_completion)
     VALUES ($1, $2, 'archived_snapshot_count_per_session', $3::jsonb, $4, $5, $6::jsonb, true, true)
     RETURNING id`,
    [
      `auto-consolidate-test-${Date.now()}-${Math.random()}`,
      `test-auto-consolidate-${Date.now()}-${Math.random()}`,
      JSON.stringify({ scope: 'all', threshold_count: opts.thresholdCount }),
      opts.debounceSeconds ?? 3600,
      defId,
      JSON.stringify(request),
    ]
  );
  return res.rows[0].id;
}

describe('task-runner: auto-consolidate-summaries trigger', () => {
  let client: Client;
  let assistantId: string;
  let jobTypeId: number;
  const sessionUuids: string[] = [];

  async function newSession(label: string): Promise<{ dbId: string; fileUuid: string }> {
    const fileUuid = crypto.randomUUID();
    sessionUuids.push(fileUuid);
    const res = await client.query<{ id: string }>(
      `INSERT INTO sessions (session_id, assistant_id, file_path, status)
       VALUES ($1, $2, $3, 'active') RETURNING id`,
      [fileUuid, assistantId, `/tmp/test-trig-cons-${label}-${fileUuid}.jsonl`]
    );
    return { dbId: res.rows[0].id, fileUuid };
  }

  async function addLiveSnapshots(sessionDbId: string, count: number): Promise<void> {
    for (let i = 0; i < count; i++) {
      const job = await client.query<{ id: string }>(
        `INSERT INTO kdag.jobs (job_type_id, assistant_id, requested_by) VALUES ($1, $2, 'test') RETURNING id`,
        [jobTypeId, assistantId]
      );
      const run = await client.query<{ id: string }>(
        `INSERT INTO kdag.job_runs (job_id, status, model) VALUES ($1, 'completed', 'test-model') RETURNING id`,
        [job.rows[0].id]
      );
      await client.query(
        `INSERT INTO session_summary_snapshots (session_id, job_run_id, content, chunk_count)
         VALUES ($1, $2, $3, 1)`,
        [sessionDbId, run.rows[0].id, `snapshot ${i}`]
      );
    }
  }

  beforeAll(async () => {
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

  beforeEach(async () => {
    // Match task-runner-triggers.test.ts: nuke everything so processTriggers
    // sees only what THIS test inserts. Otherwise seeded triggers
    // (auto-summarize, auto-consolidate) — which the test DB
    // gets from test:db:migrate — would also fire during processTriggers() and
    // contaminate result counts. And leftover trigger_fires from other suites
    // could violate the FK when their parent triggers get cleared.
    await client.query(`DELETE FROM kdag.trigger_fires`);
    await client.query(`DELETE FROM kdag.triggers`);
    await client.query(`DELETE FROM session_compactions`);
    await client.query(`DELETE FROM session_chunks`);
    await client.query(`DELETE FROM sessions`);
    sessionUuids.length = 0;
    vi.clearAllMocks();
  });

  it('fires for a session over threshold; ledger records the fire with the override session id', async () => {
    const session = await newSession('over');
    await addLiveSnapshots(session.dbId, 6); // 6 > threshold 5
    const triggerId = await insertAutoConsolidateTrigger(client, { thresholdCount: 5 });

    const result = await processTriggers();

    expect(result.triggersExamined).toBe(1);
    expect(result.matchesFound).toBe(1);
    expect(result.firesClaimed).toBe(1);

    const fires = await client.query<{ status: string; dedupe_key: string; job_id: string | null }>(
      `SELECT status, dedupe_key, job_id FROM kdag.trigger_fires WHERE trigger_id = $1`,
      [triggerId]
    );
    expect(fires.rowCount).toBe(1);
    // dedupe_key carries the matched session DB id (override.session_id).
    expect(fires.rows[0].dedupe_key).toBe(`session:${session.dbId}`);
    // Test DB lacks consolidate prompt seed, so job request creation fails
    // after the override merges. Either status is acceptable evidence that
    // the merge + create path ran end to end.
    expect(['queued', 'failed_to_create']).toContain(fires.rows[0].status);
  });

  it('does not fire for sessions at or below threshold', async () => {
    const session = await newSession('at-threshold');
    await addLiveSnapshots(session.dbId, 5); // 5 == threshold 5
    await insertAutoConsolidateTrigger(client, { thresholdCount: 5 });

    const result = await processTriggers();

    expect(result.matchesFound).toBe(0);
    expect(result.firesClaimed).toBe(0);
  });

  it('fans out per session: each over-threshold session gets its own claim', async () => {
    const s1 = await newSession('fanout-1');
    const s2 = await newSession('fanout-2');
    const s3 = await newSession('fanout-3-below');
    await addLiveSnapshots(s1.dbId, 6);
    await addLiveSnapshots(s2.dbId, 8);
    await addLiveSnapshots(s3.dbId, 2);
    const triggerId = await insertAutoConsolidateTrigger(client, { thresholdCount: 5 });

    const result = await processTriggers();

    expect(result.matchesFound).toBe(2);
    expect(result.firesClaimed).toBe(2);

    const fires = await client.query<{ dedupe_key: string }>(
      `SELECT dedupe_key FROM kdag.trigger_fires WHERE trigger_id = $1 ORDER BY dedupe_key`,
      [triggerId]
    );
    const keys = new Set(fires.rows.map(r => r.dedupe_key));
    expect(keys.has(`session:${s1.dbId}`)).toBe(true);
    expect(keys.has(`session:${s2.dbId}`)).toBe(true);
    expect(keys.has(`session:${s3.dbId}`)).toBe(false);
  });

  it('excludes trashed snapshots from the count', async () => {
    const session = await newSession('with-trash');
    await addLiveSnapshots(session.dbId, 4); // 4 live
    // Add 10 trashed snapshots — must NOT contribute to threshold check.
    await addLiveSnapshots(session.dbId, 10);
    await client.query(
      `UPDATE session_summary_snapshots
          SET trashed_at = NOW(), trashed_reason = 'user-deleted'
        WHERE session_id = $1
          AND id IN (SELECT id FROM session_summary_snapshots WHERE session_id = $1 ORDER BY created_at DESC LIMIT 10)`,
      [session.dbId]
    );
    await insertAutoConsolidateTrigger(client, { thresholdCount: 5 });

    const result = await processTriggers();

    // Live count is 4, not above threshold 5 — no match.
    expect(result.matchesFound).toBe(0);
    expect(result.firesClaimed).toBe(0);
  });

  it('debounces: two ticks in the same window produce only one fire per session', async () => {
    const session = await newSession('debounce');
    await addLiveSnapshots(session.dbId, 6);
    const triggerId = await insertAutoConsolidateTrigger(client, {
      thresholdCount: 5,
      debounceSeconds: 3600,
    });

    const first = await processTriggers();
    const second = await processTriggers();

    expect(first.firesClaimed).toBe(1);
    expect(second.firesClaimed).toBe(0);
    expect(second.firesSkipped).toBe(1);

    const count = await client.query<{ c: number }>(
      `SELECT COUNT(*)::int AS c FROM kdag.trigger_fires WHERE trigger_id = $1`,
      [triggerId]
    );
    expect(count.rows[0].c).toBe(1);
  });

  it('persists notify_live_session_id (file UUID) on the job row when notify_session_id: self matches the session', async () => {
    // Exercises the 'self' resolution path: trigger seed declares
    // notify_session_id: self; processTriggers resolves the match's DB UUID
    // to the session's file UUID (sessions.session_id) and passes that to
    // createAndRunKdagJobFromRequest as the live-session target. The job row's
    // notify_live_session_id should store the file UUID.
    //
    // Inserting the consolidate-session-summaries prompt inline so prepareJob's
    // prompt lookup succeeds and the job row actually gets INSERTed (and is
    // queryable for the assertion). The migration-only test DB doesn't seed
    // prompts. Cleaned up at end of test — but only if we actually created
    // the row (don't clobber a real seed if this suite ever runs against a
    // fully-seeded test DB).
    const preExisting = await client.query<{ id: string }>(
      `SELECT id FROM prompts WHERE handle = 'consolidate-session-summaries' LIMIT 1`
    );
    const weCreatedTheStub = preExisting.rowCount === 0;
    if (weCreatedTheStub) {
      await client.query(
        `INSERT INTO prompts (handle, title, content)
         VALUES ('consolidate-session-summaries', 'Consolidate test stub',
                 'merge these summaries: {{transcript}}')`
      );
    }

    try {
      const session = await newSession('notify-self');
      await addLiveSnapshots(session.dbId, 6);
      const triggerId = await insertAutoConsolidateTrigger(client, { thresholdCount: 5, notifySelf: true });

      const result = await processTriggers();
      expect(result.firesClaimed).toBe(1);

      const job = await client.query<{ id: string; notify_live_session_id: string | null }>(
        `SELECT id, notify_live_session_id
           FROM kdag.jobs
          WHERE launched_by_kind = 'trigger'
            AND launched_by_id = $1
          ORDER BY created_at DESC
          LIMIT 1`,
        [triggerId]
      );
      expect(job.rowCount).toBe(1);
      expect(job.rows[0].notify_live_session_id).toBe(session.fileUuid);
    } finally {
      if (weCreatedTheStub) {
        await client.query(
          `DELETE FROM prompts WHERE handle = 'consolidate-session-summaries'`
        );
      }
    }
  });
});
