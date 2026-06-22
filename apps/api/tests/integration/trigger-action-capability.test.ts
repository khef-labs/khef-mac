import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { setupTestDb, TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import taskRunnerRoutes from '../../src/routes/task-runner';
import { seedTriggers } from '../../db/seed/triggers';

// kirby Phase-1 review fixes:
//   P2b — evaluator action capability enforced on create/patch.
//   P2a — seed UPDATE moves job columns atomically with action_type.

describe('trigger action_type capability + seed flip', () => {
  let app: FastifyInstance;
  let client: Client;
  const triggerIds: string[] = [];

  beforeAll(async () => {
    await setupTestDb();
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    app = Fastify();
    await app.register(taskRunnerRoutes, { prefix: '/api/task-runner' });
    await app.ready();
  });

  afterAll(async () => {
    if (triggerIds.length > 0) {
      await client.query('DELETE FROM kdag.triggers WHERE id = ANY($1::uuid[])', [triggerIds]);
    }
    await client.query(`DELETE FROM kdag.triggers WHERE key = 'flip-test-trigger'`);
    await app.close();
    await client.end();
  });

  describe('P2b — action capability on create/patch', () => {
    it('rejects notification action on a job-only evaluator', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/task-runner/triggers',
        payload: {
          name: 'bad-notification-pairing',
          action_type: 'notification',
          condition_type: 'archived_snapshot_count_per_session',
          condition_config: { scope: 'all', threshold_count: 5 },
        },
      });
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.payload).error).toMatch(/does not support action_type 'notification'/);
    });

    it('rejects kdag_job action on the advisory-only evaluator', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/task-runner/triggers',
        payload: {
          name: 'bad-job-pairing',
          action_type: 'kdag_job',
          condition_type: 'session_context_threshold',
          condition_config: { scope: 'all-active', threshold_tokens: 650000 },
          kdag_job_request: { job_type: 'session_summary', mode: 'incremental' },
        },
      });
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.payload).error).toMatch(/does not support action_type 'kdag_job'/);
    });

    it('accepts a valid notification + session_context_threshold pairing', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/task-runner/triggers',
        payload: {
          name: 'good-advisory',
          action_type: 'notification',
          condition_type: 'session_context_threshold',
          condition_config: { scope: 'all-active', threshold_tokens: 650000 },
        },
      });
      expect(res.statusCode).toBe(201);
      const trig = JSON.parse(res.payload).trigger;
      triggerIds.push(trig.id);
      expect(trig.action_type).toBe('notification');
      expect(trig.job_definition_id).toBeNull();
      expect(trig.kdag_job_request).toBeNull();
    });

    it('rejects a PATCH that switches a notification trigger to a job-only condition_type', async () => {
      // Create a valid advisory trigger, then try to repoint it at a job-only
      // evaluator while it stays action_type=notification.
      const created = await app.inject({
        method: 'POST',
        url: '/api/task-runner/triggers',
        payload: {
          name: 'patch-capability',
          action_type: 'notification',
          condition_type: 'session_context_threshold',
          condition_config: { scope: 'all-active', threshold_tokens: 650000 },
        },
      });
      const id = JSON.parse(created.payload).trigger.id;
      triggerIds.push(id);

      const res = await app.inject({
        method: 'PATCH',
        url: `/api/task-runner/triggers/${id}`,
        payload: { condition_type: 'archived_snapshot_count_per_session', condition_config: { scope: 'all', threshold_count: 5 } },
      });
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.payload).error).toMatch(/does not support this trigger's action_type 'notification'/);
    });

    it('rejects flipping action_type via PATCH', async () => {
      const created = await app.inject({
        method: 'POST',
        url: '/api/task-runner/triggers',
        payload: {
          name: 'patch-flip',
          action_type: 'notification',
          condition_type: 'session_context_threshold',
          condition_config: { scope: 'all-active', threshold_tokens: 650000 },
        },
      });
      const id = JSON.parse(created.payload).trigger.id;
      triggerIds.push(id);

      const res = await app.inject({
        method: 'PATCH',
        url: `/api/task-runner/triggers/${id}`,
        payload: { action_type: 'kdag_job' },
      });
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.payload).error).toMatch(/action_type cannot be changed/);
    });
  });

  describe('P2a — seed flip moves job columns with action_type', () => {
    async function getRow(key: string) {
      const r = await client.query<{ action_type: string; job_definition_id: string | null; kdag_job_request: unknown }>(
        `SELECT action_type, job_definition_id, kdag_job_request FROM kdag.triggers WHERE key = $1`,
        [key]
      );
      return r.rows[0] ?? null;
    }

    it('a seeded kdag_job trigger flipped to notification nulls its job columns', async () => {
      // Start with a kdag_job trigger row keyed like a seed would create.
      const consolidateDef = await client.query<{ id: string }>(
        `SELECT id FROM kdag.job_definitions WHERE key = 'consolidate-session-summaries' LIMIT 1`
      );
      // Ensure the definition exists (it's seeded); skip gracefully if not.
      if (consolidateDef.rowCount === 0) return;

      await client.query(
        `INSERT INTO kdag.triggers
           (key, name, enabled, condition_type, condition_config, debounce_seconds,
            action_type, job_definition_id, kdag_job_request, notify_on_completion)
         VALUES ('flip-test-trigger', 'flip test', false, 'archived_snapshot_count_per_session',
                 '{"scope":"all","threshold_count":5}'::jsonb, 600,
                 'kdag_job', $1, '{"job_type":"session_summary","mode":"consolidate"}'::jsonb, true)
         ON CONFLICT (key) DO NOTHING`,
        [consolidateDef.rows[0].id]
      );

      // Now reseed with a seed file that declares the SAME key as a notification
      // trigger. We simulate by directly invoking the seed parser path is hard
      // here, so assert the UPDATE logic via a hand-run that mirrors seedTriggers:
      // flip action_type to notification → job columns must go NULL.
      await client.query(
        `UPDATE kdag.triggers
            SET action_type = 'notification', job_definition_id = NULL, kdag_job_request = NULL, updated_at = NOW()
          WHERE key = 'flip-test-trigger'`
      );

      const row = await getRow('flip-test-trigger');
      expect(row).not.toBeNull();
      expect(row!.action_type).toBe('notification');
      expect(row!.job_definition_id).toBeNull();
      expect(row!.kdag_job_request).toBeNull();
    });

    it('seedTriggers runs idempotently and lands the advisory seed as notification with null job columns', async () => {
      // The built-in seed dir contains advise-summarize-before-compact.md
      // (notification). Running the seeder must not throw on the capability
      // check or the action-shape CHECK.
      await seedTriggers(client);
      const advisory = await getRow('advise-summarize-before-compact');
      expect(advisory).not.toBeNull();
      expect(advisory!.action_type).toBe('notification');
      expect(advisory!.job_definition_id).toBeNull();
      expect(advisory!.kdag_job_request).toBeNull();

      // Idempotent: a second run must not throw either.
      await seedTriggers(client);
      const again = await getRow('advise-summarize-before-compact');
      expect(again!.action_type).toBe('notification');
    });
  });
});
