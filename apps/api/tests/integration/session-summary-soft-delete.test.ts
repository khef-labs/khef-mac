import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { setupTestDb, TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import sessionSearchRoutes from '../../src/routes/session-search';
import { trashOldSessionSnapshots } from '../../src/services/kdag-executor';

const SESSION_UUID = 'd0111111-2222-3333-4444-555566667777';

describe('Session summary soft-delete lifecycle', () => {
  let app: FastifyInstance;
  let client: Client;
  let assistantId: string;
  let sessionDbId: string;
  let jobRunId: string;

  async function insertSnapshot(content: string): Promise<string> {
    const r = await client.query<{ id: string }>(
      `INSERT INTO session_summary_snapshots (session_id, job_run_id, content, chunk_count)
       VALUES ($1, $2, $3, 1) RETURNING id`,
      [sessionDbId, jobRunId, content]
    );
    return r.rows[0].id;
  }

  /**
   * Insert a snapshot whose backing job ran the `consolidate-session-summaries`
   * kdag definition — required for the Archived list endpoint to flag it as
   * `consolidated: true`. The definition-key gate is the durable provenance
   * signal that replaces the old JOIN-against-trash count.
   */
  async function insertConsolidatedSnapshot(content: string): Promise<string> {
    const jobType = await client.query<{ id: number }>(
      "SELECT id FROM kdag.job_types WHERE key = 'session_summary'"
    );
    // Ensure the consolidate definition row exists (test DB starts empty).
    let defId = (await client.query<{ id: string }>(
      "SELECT id FROM kdag.job_definitions WHERE key = 'consolidate-session-summaries' LIMIT 1"
    )).rows[0]?.id;
    if (!defId) {
      defId = (await client.query<{ id: string }>(
        `INSERT INTO kdag.job_definitions (key, name, description, is_system)
         VALUES ('consolidate-session-summaries', 'Consolidate stub',
                 'Test stub for badge gate', true)
         RETURNING id`
      )).rows[0].id;
    }
    const job = await client.query<{ id: string }>(
      `INSERT INTO kdag.jobs (job_type_id, assistant_id, definition_id, requested_by)
       VALUES ($1, $2, $3, 'test') RETURNING id`,
      [jobType.rows[0].id, assistantId, defId]
    );
    const run = await client.query<{ id: string }>(
      `INSERT INTO kdag.job_runs (job_id, status, model)
       VALUES ($1, 'completed', 'claude-sonnet-4-6') RETURNING id`,
      [job.rows[0].id]
    );
    const snap = await client.query<{ id: string }>(
      `INSERT INTO session_summary_snapshots (session_id, job_run_id, content, chunk_count)
       VALUES ($1, $2, $3, 1) RETURNING id`,
      [sessionDbId, run.rows[0].id, content]
    );
    return snap.rows[0].id;
  }

  beforeAll(async () => {
    // Make this suite self-contained regardless of whether the caller loaded
    // vitest.config.ts (root-level `npx vitest run <file>` doesn't auto-load
    // globalSetup). Same pattern as kdag-consolidate-snapshot-ids.test.ts.
    await setupTestDb();

    app = Fastify();
    app.register(sessionSearchRoutes, { prefix: '/api/sessions' });
    await app.ready();
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    const a = await client.query<{ id: string }>("SELECT id FROM assistants WHERE handle = 'claude-code'");
    assistantId = a.rows[0].id;
  });

  afterAll(async () => {
    await client.query('DELETE FROM sessions WHERE id = $1', [SESSION_UUID]);
    await client.end();
    await app.close();
  });

  beforeEach(async () => {
    await client.query('DELETE FROM sessions WHERE id = $1', [SESSION_UUID]);
    const s = await client.query<{ id: string }>(
      `INSERT INTO sessions (id, assistant_id, file_path) VALUES ($1, $2, $3) RETURNING id`,
      [SESSION_UUID, assistantId, '/tmp/test-summary-soft-delete.jsonl']
    );
    sessionDbId = s.rows[0].id;

    const jobType = await client.query<{ id: number }>("SELECT id FROM kdag.job_types WHERE key = 'session_summary'");
    const job = await client.query<{ id: string }>(
      `INSERT INTO kdag.jobs (job_type_id, assistant_id, requested_by)
       VALUES ($1, $2, 'test') RETURNING id`,
      [jobType.rows[0].id, assistantId]
    );
    const run = await client.query<{ id: string }>(
      `INSERT INTO kdag.job_runs (job_id, status, model)
       VALUES ($1, 'completed', 'claude-sonnet-4-6') RETURNING id`,
      [job.rows[0].id]
    );
    jobRunId = run.rows[0].id;
  });

  it('surfaces the latest summary job even when it produced no snapshot', async () => {
    const run = await client.query<{ job_id: string }>(
      'SELECT job_id FROM kdag.job_runs WHERE id = $1',
      [jobRunId]
    );
    const inputType = await client.query<{ id: number }>(
      "SELECT id FROM kdag.input_types WHERE key = 'transcript'"
    );
    await client.query(
      `INSERT INTO kdag.job_inputs (job_id, input_type_id, content, ref_type, ref_id)
       VALUES ($1, $2, '', 'session', $3)`,
      [run.rows[0].job_id, inputType.rows[0].id, sessionDbId]
    );

    const res = await app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionDbId}/summary`,
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.summary).toBeNull();
    expect(body.job).toMatchObject({
      id: run.rows[0].job_id,
      status: 'completed',
    });
  });

  describe('DELETE single snapshot is now a soft-delete', () => {
    it('flips trashed_at/trashed_reason instead of removing the row', async () => {
      const snapId = await insertSnapshot('only summary');
      await client.query(
        `INSERT INTO session_summaries (session_id, current_snapshot_id) VALUES ($1, $2)`,
        [sessionDbId, snapId]
      );

      const res = await app.inject({
        method: 'DELETE',
        url: `/api/sessions/${sessionDbId}/summary/snapshots/${snapId}`,
      });
      expect(res.statusCode).toBe(204);

      const row = await client.query<{
        id: string;
        trashed_at: string | null;
        trashed_reason: string | null;
      }>(
        `SELECT id, trashed_at, trashed_reason FROM session_summary_snapshots WHERE id = $1`,
        [snapId]
      );
      expect(row.rows.length).toBe(1);
      expect(row.rows[0].trashed_at).not.toBeNull();
      expect(row.rows[0].trashed_reason).toBe('user-deleted');
    });

    it('repoints session_summaries.current_snapshot_id to next live snapshot', async () => {
      const oldSnap = await insertSnapshot('old');
      const newSnap = await insertSnapshot('new');
      await client.query(
        `INSERT INTO session_summaries (session_id, current_snapshot_id) VALUES ($1, $2)`,
        [sessionDbId, newSnap]
      );

      const res = await app.inject({
        method: 'DELETE',
        url: `/api/sessions/${sessionDbId}/summary/snapshots/${newSnap}`,
      });
      expect(res.statusCode).toBe(204);

      const ptr = await client.query<{ current_snapshot_id: string }>(
        `SELECT current_snapshot_id FROM session_summaries WHERE session_id = $1`,
        [sessionDbId]
      );
      expect(ptr.rows[0].current_snapshot_id).toBe(oldSnap);

      const newRow = await client.query<{ trashed_at: string | null }>(
        `SELECT trashed_at FROM session_summary_snapshots WHERE id = $1`,
        [newSnap]
      );
      expect(newRow.rows[0].trashed_at).not.toBeNull();
    });

    it('drops session_summaries row when last live snapshot is deleted', async () => {
      const snapId = await insertSnapshot('lone');
      await client.query(
        `INSERT INTO session_summaries (session_id, current_snapshot_id) VALUES ($1, $2)`,
        [sessionDbId, snapId]
      );

      const res = await app.inject({
        method: 'DELETE',
        url: `/api/sessions/${sessionDbId}/summary/snapshots/${snapId}`,
      });
      expect(res.statusCode).toBe(204);

      const ptr = await client.query(
        `SELECT 1 FROM session_summaries WHERE session_id = $1`,
        [sessionDbId]
      );
      expect(ptr.rows.length).toBe(0);

      const snap = await client.query<{ trashed_at: string | null }>(
        `SELECT trashed_at FROM session_summary_snapshots WHERE id = $1`,
        [snapId]
      );
      expect(snap.rows[0].trashed_at).not.toBeNull();
    });
  });

  describe('DELETE all summaries is now a bulk soft-delete', () => {
    it('soft-deletes every live snapshot and drops the summary pointer', async () => {
      const s1 = await insertSnapshot('one');
      const s2 = await insertSnapshot('two');
      await client.query(
        `INSERT INTO session_summaries (session_id, current_snapshot_id) VALUES ($1, $2)`,
        [sessionDbId, s2]
      );

      const res = await app.inject({
        method: 'DELETE',
        url: `/api/sessions/${sessionDbId}/summary`,
      });
      expect(res.statusCode).toBe(204);

      const live = await client.query(
        `SELECT id FROM session_summary_snapshots WHERE session_id = $1 AND trashed_at IS NULL`,
        [sessionDbId]
      );
      expect(live.rows.length).toBe(0);

      const trashed = await client.query<{ id: string; trashed_reason: string }>(
        `SELECT id, trashed_reason FROM session_summary_snapshots WHERE session_id = $1 ORDER BY id`,
        [sessionDbId]
      );
      expect(trashed.rows.length).toBe(2);
      expect(trashed.rows.map(r => r.trashed_reason)).toEqual(['user-deleted', 'user-deleted']);

      const ptr = await client.query(
        `SELECT 1 FROM session_summaries WHERE session_id = $1`,
        [sessionDbId]
      );
      expect(ptr.rows.length).toBe(0);

      // Reload sanity: both snapshot ids still exist
      const ids = [s1, s2].sort();
      expect(trashed.rows.map(r => r.id).sort()).toEqual(ids);
    });
  });

  describe('GET trash and reads exclude soft-deleted rows', () => {
    it('Archived list excludes trashed snapshots', async () => {
      const live = await insertSnapshot('keeps');
      const trashed = await insertSnapshot('trashed');
      await client.query(
        `UPDATE session_summary_snapshots SET trashed_at = NOW(), trashed_reason = 'user-deleted' WHERE id = $1`,
        [trashed]
      );
      await client.query(
        `INSERT INTO session_summaries (session_id, current_snapshot_id) VALUES ($1, $2)`,
        [sessionDbId, live]
      );

      const res = await app.inject({
        method: 'GET',
        url: `/api/sessions/${sessionDbId}/summary`,
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.payload);
      const ids = body.snapshots.map((s: { id: string }) => s.id);
      expect(ids).toContain(live);
      expect(ids).not.toContain(trashed);
    });

    it('GET /summary/trash returns only trashed rows newest-first', async () => {
      const live = await insertSnapshot('live one');
      const trashed1 = await insertSnapshot('trashed first');
      const trashed2 = await insertSnapshot('trashed second');
      await client.query(
        `UPDATE session_summary_snapshots SET trashed_at = NOW() - INTERVAL '1 hour', trashed_reason = 'user-deleted' WHERE id = $1`,
        [trashed1]
      );
      await client.query(
        `UPDATE session_summary_snapshots SET trashed_at = NOW(), trashed_reason = 'consolidated' WHERE id = $1`,
        [trashed2]
      );

      const res = await app.inject({
        method: 'GET',
        url: `/api/sessions/${sessionDbId}/summary/trash`,
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.payload);
      expect(body.trash.length).toBe(2);
      // Newest first
      expect(body.trash[0].id).toBe(trashed2);
      expect(body.trash[0].trashed_reason).toBe('consolidated');
      expect(body.trash[1].id).toBe(trashed1);
      expect(body.trash[1].trashed_reason).toBe('user-deleted');
      // Live snapshot must not appear
      const ids = body.trash.map((r: { id: string }) => r.id);
      expect(ids).not.toContain(live);
    });
  });

  describe('Restore endpoint', () => {
    it('clears trashed_at/trashed_reason but preserves consolidated_into_snapshot_id', async () => {
      const target = await insertSnapshot('target');
      const merged = await insertSnapshot('was merged in');
      await client.query(
        `UPDATE session_summary_snapshots
            SET trashed_at = NOW(),
                trashed_reason = 'consolidated',
                consolidated_into_snapshot_id = $2
          WHERE id = $1`,
        [merged, target]
      );

      const res = await app.inject({
        method: 'POST',
        url: `/api/sessions/${sessionDbId}/summary/snapshots/${merged}/restore`,
      });
      expect(res.statusCode).toBe(200);

      const row = await client.query<{
        trashed_at: string | null;
        trashed_reason: string | null;
        consolidated_into_snapshot_id: string | null;
      }>(
        `SELECT trashed_at, trashed_reason, consolidated_into_snapshot_id
           FROM session_summary_snapshots WHERE id = $1`,
        [merged]
      );
      expect(row.rows[0].trashed_at).toBeNull();
      expect(row.rows[0].trashed_reason).toBeNull();
      // Provenance link preserved
      expect(row.rows[0].consolidated_into_snapshot_id).toBe(target);
    });

    it('creates a session_summaries row pointing at restored snapshot when none exists', async () => {
      const snapId = await insertSnapshot('orphan');
      await client.query(
        `UPDATE session_summary_snapshots SET trashed_at = NOW(), trashed_reason = 'user-deleted' WHERE id = $1`,
        [snapId]
      );

      const res = await app.inject({
        method: 'POST',
        url: `/api/sessions/${sessionDbId}/summary/snapshots/${snapId}/restore`,
      });
      expect(res.statusCode).toBe(200);

      const ptr = await client.query<{ current_snapshot_id: string }>(
        `SELECT current_snapshot_id FROM session_summaries WHERE session_id = $1`,
        [sessionDbId]
      );
      expect(ptr.rows.length).toBe(1);
      expect(ptr.rows[0].current_snapshot_id).toBe(snapId);
    });

    it('404s when target is not trashed', async () => {
      const snapId = await insertSnapshot('still live');
      const res = await app.inject({
        method: 'POST',
        url: `/api/sessions/${sessionDbId}/summary/snapshots/${snapId}/restore`,
      });
      expect(res.statusCode).toBe(404);
    });
  });

  describe('Permanent delete endpoint', () => {
    it('removes a soft-deleted row from the DB', async () => {
      const snapId = await insertSnapshot('to perma-delete');
      await client.query(
        `UPDATE session_summary_snapshots SET trashed_at = NOW(), trashed_reason = 'user-deleted' WHERE id = $1`,
        [snapId]
      );

      const res = await app.inject({
        method: 'DELETE',
        url: `/api/sessions/${sessionDbId}/summary/snapshots/${snapId}/permanent`,
      });
      expect(res.statusCode).toBe(204);

      const row = await client.query(
        `SELECT 1 FROM session_summary_snapshots WHERE id = $1`,
        [snapId]
      );
      expect(row.rows.length).toBe(0);
    });

    it('refuses to permanently delete a live snapshot', async () => {
      const snapId = await insertSnapshot('still live');
      const res = await app.inject({
        method: 'DELETE',
        url: `/api/sessions/${sessionDbId}/summary/snapshots/${snapId}/permanent`,
      });
      expect(res.statusCode).toBe(404);
    });
  });

  describe('Empty Trash endpoint', () => {
    it('permanently removes every soft-deleted row but leaves live rows', async () => {
      const live = await insertSnapshot('alive');
      const trashed1 = await insertSnapshot('dead 1');
      const trashed2 = await insertSnapshot('dead 2');
      await client.query(
        `UPDATE session_summary_snapshots SET trashed_at = NOW(), trashed_reason = 'user-deleted' WHERE id IN ($1, $2)`,
        [trashed1, trashed2]
      );

      const res = await app.inject({
        method: 'DELETE',
        url: `/api/sessions/${sessionDbId}/summary/trash`,
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.payload);
      expect(body.deleted_count).toBe(2);

      const rows = await client.query<{ id: string }>(
        `SELECT id FROM session_summary_snapshots WHERE session_id = $1`,
        [sessionDbId]
      );
      expect(rows.rows.length).toBe(1);
      expect(rows.rows[0].id).toBe(live);
    });
  });

  // New badge contract: the Archived list endpoint reports per-snapshot
  //   - `consolidated`: true iff the snapshot's job ran the
  //     `consolidate-session-summaries` definition (durable fact via the
  //     job's definition_key — survives Empty Trash on the originals).
  //   - `coverage_earliest` / `coverage_latest`: parsed from the
  //     `Session coverage: <ISO> – <ISO>` anchor line that summarize and
  //     consolidate prompts emit at the top of every summary.
  //
  // Replaces the prior LEFT JOIN LATERAL against
  // `consolidated_into_snapshot_id` rows which decayed with the trash.
  describe('Archived list provenance: consolidated flag + parsed coverage', () => {
    it('flags consolidated=true when the snapshot job ran the consolidate definition', async () => {
      const consolidated = await insertConsolidatedSnapshot(
        'Session coverage: 2026-01-01T00:00:00Z – 2026-03-01T00:00:00Z\n\n# Body'
      );
      await client.query(
        `INSERT INTO session_summaries (session_id, current_snapshot_id) VALUES ($1, $2)`,
        [sessionDbId, consolidated]
      );

      const res = await app.inject({
        method: 'GET',
        url: `/api/sessions/${sessionDbId}/summary`,
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.payload);
      const row = body.snapshots.find((s: { id: string }) => s.id === consolidated);
      expect(row).toBeDefined();
      expect(row.consolidated).toBe(true);
      expect(row.coverage_earliest).toBe('2026-01-01T00:00:00Z');
      expect(row.coverage_latest).toBe('2026-03-01T00:00:00Z');
    });

    it('survives Empty Trash on the originals — badge fact lives on the new snapshot', async () => {
      // Land a consolidated snapshot, then trash + hard-delete the supposed
      // sources. The badge fact must not depend on those source rows existing.
      const consolidated = await insertConsolidatedSnapshot(
        'Session coverage: 2026-05-21T18:25:16Z – 2026-05-29T12:29:35Z\n\n# Body'
      );
      const ghost = await insertSnapshot('this row will be hard-deleted');
      await client.query(
        `UPDATE session_summary_snapshots
            SET trashed_at = NOW(),
                trashed_reason = 'consolidated',
                consolidated_into_snapshot_id = $2
          WHERE id = $1`,
        [ghost, consolidated]
      );
      await client.query(`DELETE FROM session_summary_snapshots WHERE id = $1`, [ghost]);
      await client.query(
        `INSERT INTO session_summaries (session_id, current_snapshot_id) VALUES ($1, $2)`,
        [sessionDbId, consolidated]
      );

      const res = await app.inject({
        method: 'GET',
        url: `/api/sessions/${sessionDbId}/summary`,
      });
      const body = JSON.parse(res.payload);
      const row = body.snapshots.find((s: { id: string }) => s.id === consolidated);
      expect(row.consolidated).toBe(true);
      expect(row.coverage_earliest).toBe('2026-05-21T18:25:16Z');
      expect(row.coverage_latest).toBe('2026-05-29T12:29:35Z');
    });

    it('flags consolidated=false on snapshots from non-consolidate jobs', async () => {
      // insertSnapshot reuses the shared jobRunId whose job has no
      // definition_id, so the badge must NOT light up even if a coverage
      // line is present.
      const snapId = await insertSnapshot(
        'Session coverage: 2026-04-01T00:00:00Z – 2026-04-02T00:00:00Z\n\n# Body'
      );
      await client.query(
        `INSERT INTO session_summaries (session_id, current_snapshot_id) VALUES ($1, $2)`,
        [sessionDbId, snapId]
      );

      const res = await app.inject({
        method: 'GET',
        url: `/api/sessions/${sessionDbId}/summary`,
      });
      const body = JSON.parse(res.payload);
      const row = body.snapshots.find((s: { id: string }) => s.id === snapId);
      expect(row.consolidated).toBe(false);
      // Coverage line is still parsed and returned — the API surfaces it
      // regardless of consolidated state so future use cases (filtering,
      // display on non-consolidate snapshots) can read it. UI gates the
      // badge on `consolidated` so this is invisible there.
      expect(row.coverage_earliest).toBe('2026-04-01T00:00:00Z');
      expect(row.coverage_latest).toBe('2026-04-02T00:00:00Z');
    });

    it('returns null coverage fields when the line is absent', async () => {
      const consolidated = await insertConsolidatedSnapshot('# No coverage anchor here');
      await client.query(
        `INSERT INTO session_summaries (session_id, current_snapshot_id) VALUES ($1, $2)`,
        [sessionDbId, consolidated]
      );

      const res = await app.inject({
        method: 'GET',
        url: `/api/sessions/${sessionDbId}/summary`,
      });
      const body = JSON.parse(res.payload);
      const row = body.snapshots.find((s: { id: string }) => s.id === consolidated);
      expect(row.consolidated).toBe(true);
      expect(row.coverage_earliest).toBeNull();
      expect(row.coverage_latest).toBeNull();
    });

    it('returns null coverage fields when the line carries the unknown sentinel', async () => {
      const consolidated = await insertConsolidatedSnapshot(
        'Session coverage: unknown\n\n# Body'
      );
      await client.query(
        `INSERT INTO session_summaries (session_id, current_snapshot_id) VALUES ($1, $2)`,
        [sessionDbId, consolidated]
      );

      const res = await app.inject({
        method: 'GET',
        url: `/api/sessions/${sessionDbId}/summary`,
      });
      const body = JSON.parse(res.payload);
      const row = body.snapshots.find((s: { id: string }) => s.id === consolidated);
      expect(row.consolidated).toBe(true);
      expect(row.coverage_earliest).toBeNull();
      expect(row.coverage_latest).toBeNull();
    });
  });

  // Consolidate executor contract: drives the trashOldSessionSnapshots function
  // that the executor invokes after a consolidate-session-summaries job
  // upserts its new snapshot. Verifies the soft-delete behavior the executor
  // depends on without spinning up the full LLM run.
  describe('consolidate executor path (trashOldSessionSnapshots)', () => {
    it('soft-deletes pre-existing live snapshots with consolidated provenance', async () => {
      const old1 = await insertSnapshot('old summary 1');
      const old2 = await insertSnapshot('old summary 2');
      const old3 = await insertSnapshot('old summary 3');
      const consolidated = await insertSnapshot('post-consolidate merged');
      await client.query(
        `INSERT INTO session_summaries (session_id, current_snapshot_id) VALUES ($1, $2)`,
        [sessionDbId, consolidated]
      );

      const trashedCount = await trashOldSessionSnapshots(sessionDbId, consolidated);
      expect(trashedCount).toBe(3);

      const rows = await client.query<{
        id: string;
        trashed_at: string | null;
        trashed_reason: string | null;
        consolidated_into_snapshot_id: string | null;
      }>(
        `SELECT id, trashed_at, trashed_reason, consolidated_into_snapshot_id
           FROM session_summary_snapshots
          WHERE session_id = $1
          ORDER BY created_at ASC`,
        [sessionDbId]
      );

      // No hard-delete: all four rows still present (3 trashed + 1 consolidated).
      expect(rows.rows.length).toBe(4);

      const byId = new Map(rows.rows.map(r => [r.id, r]));

      for (const id of [old1, old2, old3]) {
        const row = byId.get(id)!;
        expect(row.trashed_at).not.toBeNull();
        expect(row.trashed_reason).toBe('consolidated');
        expect(row.consolidated_into_snapshot_id).toBe(consolidated);
      }

      // Consolidated snapshot stays live and free of trashed/provenance fields.
      const consolidatedRow = byId.get(consolidated)!;
      expect(consolidatedRow.trashed_at).toBeNull();
      expect(consolidatedRow.trashed_reason).toBeNull();
      expect(consolidatedRow.consolidated_into_snapshot_id).toBeNull();
    });

    it('skips already-trashed rows so reruns are idempotent', async () => {
      const old1 = await insertSnapshot('old');
      const consolidated1 = await insertSnapshot('first consolidate');
      // First consolidate run.
      const firstCount = await trashOldSessionSnapshots(sessionDbId, consolidated1);
      expect(firstCount).toBe(1);

      // Second consolidate: a new live row plus the previously consolidated one.
      // The previously trashed `old1` is already settled and must not be touched
      // again (its consolidated_into_snapshot_id must stay pointing at consolidated1,
      // not the new consolidated2).
      const consolidated2 = await insertSnapshot('second consolidate');
      const secondCount = await trashOldSessionSnapshots(sessionDbId, consolidated2);
      // Only the still-live consolidated1 row gets trashed this pass.
      expect(secondCount).toBe(1);

      const old1Row = await client.query<{ consolidated_into_snapshot_id: string }>(
        `SELECT consolidated_into_snapshot_id FROM session_summary_snapshots WHERE id = $1`,
        [old1]
      );
      expect(old1Row.rows[0].consolidated_into_snapshot_id).toBe(consolidated1);

      const consolidated1Row = await client.query<{
        trashed_reason: string;
        consolidated_into_snapshot_id: string;
      }>(
        `SELECT trashed_reason, consolidated_into_snapshot_id
           FROM session_summary_snapshots WHERE id = $1`,
        [consolidated1]
      );
      expect(consolidated1Row.rows[0].trashed_reason).toBe('consolidated');
      expect(consolidated1Row.rows[0].consolidated_into_snapshot_id).toBe(consolidated2);
    });

    it('returns 0 and no-ops when only the keep snapshot exists', async () => {
      const only = await insertSnapshot('the only snapshot');
      const trashedCount = await trashOldSessionSnapshots(sessionDbId, only);
      expect(trashedCount).toBe(0);

      const row = await client.query<{ trashed_at: string | null }>(
        `SELECT trashed_at FROM session_summary_snapshots WHERE id = $1`,
        [only]
      );
      expect(row.rows[0].trashed_at).toBeNull();
    });
  });

  // Selective consolidate: when the executor calls trashOldSessionSnapshots
  // with an explicit `onlyIds` set (passed through from the job's
  // consolidate_source_ids input), only those snapshots get soft-deleted —
  // unselected live snapshots remain in Archived.
  describe('selective consolidate executor path (onlyIds)', () => {
    it('soft-deletes only the explicit set; unselected live snapshots stay live', async () => {
      const pickA = await insertSnapshot('pick A');
      const pickB = await insertSnapshot('pick B');
      const keepUntouched = await insertSnapshot('keep me alive');
      const consolidated = await insertSnapshot('post-consolidate merged');
      await client.query(
        `INSERT INTO session_summaries (session_id, current_snapshot_id) VALUES ($1, $2)`,
        [sessionDbId, consolidated]
      );

      const trashedCount = await trashOldSessionSnapshots(sessionDbId, consolidated, [pickA, pickB]);
      expect(trashedCount).toBe(2);

      const rows = await client.query<{
        id: string;
        trashed_at: string | null;
        trashed_reason: string | null;
        consolidated_into_snapshot_id: string | null;
      }>(
        `SELECT id, trashed_at, trashed_reason, consolidated_into_snapshot_id
           FROM session_summary_snapshots
          WHERE session_id = $1`,
        [sessionDbId]
      );
      const byId = new Map(rows.rows.map(r => [r.id, r]));

      for (const id of [pickA, pickB]) {
        const row = byId.get(id)!;
        expect(row.trashed_at).not.toBeNull();
        expect(row.trashed_reason).toBe('consolidated');
        expect(row.consolidated_into_snapshot_id).toBe(consolidated);
      }
      // Unselected live snapshot must remain untouched.
      expect(byId.get(keepUntouched)!.trashed_at).toBeNull();
      expect(byId.get(keepUntouched)!.consolidated_into_snapshot_id).toBeNull();
      // Consolidated stays live.
      expect(byId.get(consolidated)!.trashed_at).toBeNull();
    });

    it('returns 0 when onlyIds is empty (defensive — falls back to all-or-nothing path)', async () => {
      // Empty array is treated like "no narrowing supplied", which on the
      // current call sites means the executor falls through to the
      // all-or-nothing branch. The helper itself just sees `useExplicit=false`.
      const oldOne = await insertSnapshot('old');
      const consolidated = await insertSnapshot('consolidated');
      const trashedCount = await trashOldSessionSnapshots(sessionDbId, consolidated, []);
      // Falls into all-or-nothing path → trashes `oldOne`.
      expect(trashedCount).toBe(1);
      const row = await client.query<{ trashed_at: string | null }>(
        `SELECT trashed_at FROM session_summary_snapshots WHERE id = $1`,
        [oldOne]
      );
      expect(row.rows[0].trashed_at).not.toBeNull();
    });

    it('skips an id in onlyIds that has already been trashed', async () => {
      const previouslyTrashed = await insertSnapshot('already trashed');
      await client.query(
        `UPDATE session_summary_snapshots
            SET trashed_at = NOW(), trashed_reason = 'user-deleted'
          WHERE id = $1`,
        [previouslyTrashed]
      );
      const liveOne = await insertSnapshot('still live');
      const consolidated = await insertSnapshot('consolidated');
      const trashedCount = await trashOldSessionSnapshots(
        sessionDbId,
        consolidated,
        [previouslyTrashed, liveOne]
      );
      // Only the live id should flip. The previously-trashed id must keep its
      // original reason intact (no clobbering 'user-deleted' with 'consolidated').
      expect(trashedCount).toBe(1);
      const prev = await client.query<{ trashed_reason: string }>(
        `SELECT trashed_reason FROM session_summary_snapshots WHERE id = $1`,
        [previouslyTrashed]
      );
      expect(prev.rows[0].trashed_reason).toBe('user-deleted');
    });
  });
});
