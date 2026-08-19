import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { Client } from 'pg';
import { TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import { archivedSnapshotCountPerSessionEvaluator } from '../../src/services/task-runner/conditions/archived-snapshot-count-per-session';

describe('archived_snapshot_count_per_session evaluator', () => {
  let client: Client;
  let assistantId: string;
  let jobTypeId: number;
  const sessionUuids: string[] = [];
  const identityNames: string[] = [];

  async function newSession(label: string): Promise<string> {
    const fileUuid = crypto.randomUUID();
    sessionUuids.push(fileUuid);
    const res = await client.query<{ id: string }>(
      `INSERT INTO sessions (session_id, assistant_id, file_path, status)
       VALUES ($1, $2, $3, 'active') RETURNING id`,
      [fileUuid, assistantId, `/tmp/test-arch-count-${label}.jsonl`]
    );
    return res.rows[0].id;
  }

  async function addSnapshots(sessionDbId: string, count: number, opts: { trashed?: boolean } = {}): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const job = await client.query<{ id: string }>(
        `INSERT INTO kdag.jobs (job_type_id, assistant_id, requested_by) VALUES ($1, $2, 'test') RETURNING id`,
        [jobTypeId, assistantId]
      );
      const run = await client.query<{ id: string }>(
        `INSERT INTO kdag.job_runs (job_id, status, model) VALUES ($1, 'completed', 'test-model') RETURNING id`,
        [job.rows[0].id]
      );
      const snap = await client.query<{ id: string }>(
        `INSERT INTO session_summary_snapshots (session_id, job_run_id, content, chunk_count, trashed_at, trashed_reason)
         VALUES ($1, $2, $3, 1, $4, $5) RETURNING id`,
        [
          sessionDbId,
          run.rows[0].id,
          `snapshot ${i}`,
          opts.trashed ? new Date() : null,
          opts.trashed ? 'user-deleted' : null,
        ]
      );
      ids.push(snap.rows[0].id);
    }
    return ids;
  }

  async function createIdentity(currentSessionDbId: string, memberDbIds: string[]): Promise<string> {
    const name = `arch_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    identityNames.push(name);
    const identity = await client.query<{ id: string }>(
      `INSERT INTO session_identities (name, normalized_name, current_session_id)
       VALUES ($1, $1, $2)
       RETURNING id`,
      [name, currentSessionDbId]
    );
    for (const memberDbId of memberDbIds) {
      await client.query(
        `INSERT INTO session_identity_members (identity_id, session_id)
         VALUES ($1, $2)`,
        [identity.rows[0].id, memberDbId]
      );
    }
    return identity.rows[0].id;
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
    if (identityNames.length > 0) {
      await client.query('DELETE FROM session_identities WHERE normalized_name = ANY($1::text[])', [identityNames]);
    }
    if (sessionUuids.length > 0) {
      await client.query(
        'DELETE FROM sessions WHERE session_id = ANY($1::varchar[])',
        [sessionUuids]
      );
    }
    await client.end();
  });

  beforeEach(async () => {
    if (identityNames.length > 0) {
      await client.query('DELETE FROM session_identities WHERE normalized_name = ANY($1::text[])', [identityNames]);
      identityNames.length = 0;
    }
    if (sessionUuids.length > 0) {
      await client.query(
        'DELETE FROM sessions WHERE session_id = ANY($1::varchar[])',
        [sessionUuids]
      );
      sessionUuids.length = 0;
    }
  });

  describe('validateConfig', () => {
    it('rejects missing threshold_count', () => {
      const reason = archivedSnapshotCountPerSessionEvaluator.validateConfig!({});
      expect(reason).toMatch(/threshold_count/);
    });

    it('rejects threshold_count below 2', () => {
      const reason = archivedSnapshotCountPerSessionEvaluator.validateConfig!({ threshold_count: 1 });
      expect(reason).toMatch(/>= 2/);
    });

    it('accepts threshold_count = 2 with no scope', () => {
      const reason = archivedSnapshotCountPerSessionEvaluator.validateConfig!({ threshold_count: 2 });
      expect(reason).toBeNull();
    });

    it('rejects scope=session without session_id', () => {
      const reason = archivedSnapshotCountPerSessionEvaluator.validateConfig!({
        threshold_count: 5,
        scope: 'session',
      });
      expect(reason).toMatch(/session_id/);
    });
  });

  describe('evaluate', () => {
    it('matches a session above threshold', async () => {
      const sessionId = await newSession('above');
      await addSnapshots(sessionId, 6);

      const matches = await archivedSnapshotCountPerSessionEvaluator.evaluate({ threshold_count: 5 });
      const ours = matches.filter(m => m.dedupeKey === `session:${sessionId}`);
      expect(ours.length).toBe(1);
      expect(ours[0].override).toEqual({
        job_type: 'session_summary',
        mode: 'consolidate',
        session_id: sessionId,
      });
    });

    it('skips sessions at or below threshold', async () => {
      const sessionId = await newSession('at-threshold');
      await addSnapshots(sessionId, 5);

      const matches = await archivedSnapshotCountPerSessionEvaluator.evaluate({ threshold_count: 5 });
      const ours = matches.filter(m => m.dedupeKey === `session:${sessionId}`);
      expect(ours.length).toBe(0);
    });

    it('excludes trashed snapshots from the count', async () => {
      const sessionId = await newSession('mixed');
      await addSnapshots(sessionId, 5); // 5 live
      await addSnapshots(sessionId, 10, { trashed: true }); // 10 trashed (do not count)

      const matches = await archivedSnapshotCountPerSessionEvaluator.evaluate({ threshold_count: 5 });
      const ours = matches.filter(m => m.dedupeKey === `session:${sessionId}`);
      expect(ours.length).toBe(0); // live count is 5, not above threshold
    });

    it('counts only live snapshots when over threshold', async () => {
      const sessionId = await newSession('over-via-live');
      await addSnapshots(sessionId, 8); // 8 live
      await addSnapshots(sessionId, 3, { trashed: true });

      const matches = await archivedSnapshotCountPerSessionEvaluator.evaluate({ threshold_count: 5 });
      const ours = matches.filter(m => m.dedupeKey === `session:${sessionId}`);
      expect(ours.length).toBe(1);
    });

    it('skips when a pending/running session_summary job exists for the session', async () => {
      const sessionId = await newSession('pending-job');
      await addSnapshots(sessionId, 10);

      // Insert a pending session_summary job + run pointing at this session.
      const job = await client.query<{ id: string }>(
        `INSERT INTO kdag.jobs (job_type_id, assistant_id, requested_by) VALUES ($1, $2, 'test') RETURNING id`,
        [jobTypeId, assistantId]
      );
      await client.query(
        `INSERT INTO kdag.job_runs (job_id, status, model) VALUES ($1, 'pending', 'test-model')`,
        [job.rows[0].id]
      );
      const transcriptType = await client.query<{ id: number }>(
        "SELECT id FROM kdag.input_types WHERE key = 'transcript'"
      );
      await client.query(
        `INSERT INTO kdag.job_inputs (job_id, input_type_id, content, ref_type, ref_id)
         VALUES ($1, $2, $3, 'session', $4)`,
        [job.rows[0].id, transcriptType.rows[0].id, 'placeholder', sessionId]
      );

      const matches = await archivedSnapshotCountPerSessionEvaluator.evaluate({ threshold_count: 5 });
      const ours = matches.filter(m => m.dedupeKey === `session:${sessionId}`);
      expect(ours.length).toBe(0);
    });

    it('fans out across multiple sessions over threshold', async () => {
      const s1 = await newSession('multi-1');
      const s2 = await newSession('multi-2');
      const s3 = await newSession('multi-3');
      await addSnapshots(s1, 7);
      await addSnapshots(s2, 7);
      await addSnapshots(s3, 2); // below threshold

      const matches = await archivedSnapshotCountPerSessionEvaluator.evaluate({ threshold_count: 5 });
      const matched = new Set(matches.map(m => m.dedupeKey));
      expect(matched.has(`session:${s1}`)).toBe(true);
      expect(matched.has(`session:${s2}`)).toBe(true);
      expect(matched.has(`session:${s3}`)).toBe(false);
    });

    it('aggregates identity member snapshots into one current-holder match', async () => {
      const previous = await newSession('identity-prev');
      const current = await newSession('identity-current');
      await addSnapshots(previous, 3);
      await addSnapshots(current, 3);
      const identityId = await createIdentity(current, [previous, current]);

      const matches = await archivedSnapshotCountPerSessionEvaluator.evaluate({ threshold_count: 5 });

      const identityMatches = matches.filter(m => m.dedupeKey === `identity:${identityId}`);
      expect(identityMatches).toHaveLength(1);
      expect(identityMatches[0].override).toEqual({
        job_type: 'session_summary',
        mode: 'consolidate',
        session_id: current,
      });
      expect(matches.some(m => m.dedupeKey === `session:${previous}`)).toBe(false);
      expect(matches.some(m => m.dedupeKey === `session:${current}`)).toBe(false);
    });

    it('skips an identity when any member has a pending summary run', async () => {
      const previous = await newSession('identity-pending-prev');
      const current = await newSession('identity-pending-current');
      await addSnapshots(previous, 3);
      await addSnapshots(current, 3);
      const identityId = await createIdentity(current, [previous, current]);

      const job = await client.query<{ id: string }>(
        `INSERT INTO kdag.jobs (job_type_id, assistant_id, requested_by) VALUES ($1, $2, 'test') RETURNING id`,
        [jobTypeId, assistantId]
      );
      await client.query(
        `INSERT INTO kdag.job_runs (job_id, status, model) VALUES ($1, 'pending', 'test-model')`,
        [job.rows[0].id]
      );
      const transcriptType = await client.query<{ id: number }>(
        "SELECT id FROM kdag.input_types WHERE key = 'transcript'"
      );
      await client.query(
        `INSERT INTO kdag.job_inputs (job_id, input_type_id, content, ref_type, ref_id)
         VALUES ($1, $2, $3, 'session', $4)`,
        [job.rows[0].id, transcriptType.rows[0].id, 'placeholder', previous]
      );

      const matches = await archivedSnapshotCountPerSessionEvaluator.evaluate({ threshold_count: 5 });
      expect(matches.some(m => m.dedupeKey === `identity:${identityId}`)).toBe(false);
    });

    it('scope=session filters to one session (DB id)', async () => {
      const target = await newSession('scoped-target');
      const other = await newSession('scoped-other');
      await addSnapshots(target, 6);
      await addSnapshots(other, 6);

      const matches = await archivedSnapshotCountPerSessionEvaluator.evaluate({
        threshold_count: 5,
        scope: 'session',
        session_id: target,
      });
      const matched = new Set(matches.map(m => m.dedupeKey));
      expect(matched.has(`session:${target}`)).toBe(true);
      expect(matched.has(`session:${other}`)).toBe(false);
    });

    it('scope=session also accepts the original file UUID', async () => {
      const target = await newSession('scoped-by-file-uuid');
      await addSnapshots(target, 6);
      // sessionUuids[last] is the file UUID for the target.
      const fileUuid = sessionUuids[sessionUuids.length - 1];

      const matches = await archivedSnapshotCountPerSessionEvaluator.evaluate({
        threshold_count: 5,
        scope: 'session',
        session_id: fileUuid,
      });
      const matched = matches.filter(m => m.dedupeKey === `session:${target}`);
      expect(matched.length).toBe(1);
    });
  });
});
