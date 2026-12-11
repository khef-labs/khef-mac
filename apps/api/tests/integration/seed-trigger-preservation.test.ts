import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { Client } from 'pg';
import { TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import { seedTriggers } from '../../db/seed/triggers';

// Verifies the trigger seeder honors decision memory
// trigger-reseed-preservation-policy (00000000-0000-7000-8000-e91293dfe4f4):
// on reseed, refresh only seed-owned identity/docs/wiring fields and preserve
// every user-tunable runtime field. Tests use the real seed file
// auto-consolidate-summaries.md (its definition is present in the test DB).

const SEED_KEY = 'auto-consolidate-summaries';

describe('trigger seeder reseed preservation', () => {
  let client: Client;
  let stubbedDefinitions = false;

  // The seed file SEED_KEY references definition 'consolidate-session-summaries'.
  // The migration-only test DB doesn't ship that definition — without a stub
  // the seeder logs "skipped — definition not found" and writes nothing. The
  // executor never runs in this suite (no calls to executeJob), so a stub
  // row is sufficient FK target.
  async function ensureSeededDefinitionStubs() {
    if (stubbedDefinitions) return;
    const key = 'consolidate-session-summaries';
    const existing = await client.query<{ id: string }>(
      `SELECT id FROM kdag.job_definitions WHERE key = $1 LIMIT 1`,
      [key]
    );
    if (existing.rowCount === 0) {
      await client.query(
        `INSERT INTO kdag.job_definitions (key, name, description, is_system)
         VALUES ($1, $2, 'Test stub: real seed not present in migration-only test DB', true)`,
        [key, key]
      );
    }
    stubbedDefinitions = true;
  }

  beforeAll(async () => {
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    await ensureSeededDefinitionStubs();
  });

  afterAll(async () => {
    await client.end();
  });

  beforeEach(async () => {
    // Start each test from scratch: ensure no row exists for our test key.
    await client.query(`DELETE FROM kdag.triggers WHERE key = $1`, [SEED_KEY]);
  });

  describe('create path: first INSERT from seed file', () => {
    it('inserts a fresh row carrying every field from the seed file', async () => {
      await seedTriggers(client);

      const row = await client.query<{
        name: string;
        description: string | null;
        condition_type: string;
        condition_config: Record<string, unknown>;
        debounce_seconds: number;
        kdag_job_request: Record<string, unknown>;
        enabled: boolean;
        notify_on_completion: boolean;
      }>(
        `SELECT name, description, condition_type, condition_config,
                debounce_seconds, kdag_job_request, enabled, notify_on_completion
           FROM kdag.triggers WHERE key = $1`,
        [SEED_KEY]
      );
      expect(row.rowCount).toBe(1);

      // Seed file ships with these defaults; assert each lands.
      expect(row.rows[0].name).toMatch(/Auto-consolidate/);
      expect(row.rows[0].condition_type).toBe('archived_snapshot_count_per_session');
      expect(row.rows[0].condition_config).toEqual({ scope: 'all', threshold_count: 15 });
      expect(row.rows[0].debounce_seconds).toBe(3600);
      expect(row.rows[0].kdag_job_request).toMatchObject({
        job_type: 'session_summary',
        mode: 'consolidate',
        notify_session_id: 'self',
      });
      expect(row.rows[0].enabled).toBe(false);
      expect(row.rows[0].notify_on_completion).toBe(true);
    });
  });

  describe('reseed path: existing row preserves runtime tuning', () => {
    it('preserves condition_config, debounce_seconds, kdag_job_request, enabled, notify_on_completion across reseed', async () => {
      // 1. Initial seed creates the row from the file.
      await seedTriggers(client);

      // 2. Simulate the user tuning every runtime field via the UI's
      //    PATCH /api/task-runner/triggers/:id endpoint.
      const userTunedConfig = { scope: 'all', threshold_count: 50 };
      const userTunedRequest = {
        job_type: 'session_summary',
        mode: 'consolidate',
        notify_session_id: 'self',
        model: 'claude-haiku-4-5-20251001',
      };
      await client.query(
        `UPDATE kdag.triggers
            SET condition_config = $2::jsonb,
                debounce_seconds = $3,
                kdag_job_request = $4::jsonb,
                enabled = true,
                notify_on_completion = false
          WHERE key = $1`,
        [
          SEED_KEY,
          JSON.stringify(userTunedConfig),
          7200,
          JSON.stringify(userTunedRequest),
        ]
      );

      // 3. Reseed (simulating npm run db:seed:sync after a pull).
      await seedTriggers(client);

      // 4. Every runtime field still carries the user's tuning.
      const row = await client.query<{
        condition_config: Record<string, unknown>;
        debounce_seconds: number;
        kdag_job_request: Record<string, unknown>;
        enabled: boolean;
        notify_on_completion: boolean;
      }>(
        `SELECT condition_config, debounce_seconds, kdag_job_request,
                enabled, notify_on_completion
           FROM kdag.triggers WHERE key = $1`,
        [SEED_KEY]
      );
      expect(row.rows[0].condition_config).toEqual(userTunedConfig);
      expect(row.rows[0].debounce_seconds).toBe(7200);
      expect(row.rows[0].kdag_job_request).toEqual(userTunedRequest);
      expect(row.rows[0].enabled).toBe(true);
      expect(row.rows[0].notify_on_completion).toBe(false);
    });

    it('refreshes name and description from the seed file on reseed', async () => {
      // 1. Initial seed.
      await seedTriggers(client);

      // 2. Mutate name and description to simulate stale UI edits or an
      //    older seed shipped with worse copy.
      await client.query(
        `UPDATE kdag.triggers
            SET name = $2, description = $3
          WHERE key = $1`,
        [SEED_KEY, 'Stale name from a previous seed', 'Stale description']
      );

      // 3. Reseed should pull fresh name/description from the seed file.
      await seedTriggers(client);

      const row = await client.query<{ name: string; description: string | null }>(
        `SELECT name, description FROM kdag.triggers WHERE key = $1`,
        [SEED_KEY]
      );
      // Seed file's name starts with "Auto-consolidate"; whatever the exact
      // wording, the stale text must be gone.
      expect(row.rows[0].name).not.toBe('Stale name from a previous seed');
      expect(row.rows[0].name).toMatch(/Auto-consolidate/);
      expect(row.rows[0].description).not.toBe('Stale description');
      expect(row.rows[0].description).toBeTruthy();
    });

    it('updates job_definition_id from the seed (FK wiring stays authoritative)', async () => {
      await seedTriggers(client);

      // Record the seeded definition id. Then point the row at a different
      // definition (anything else with a valid id) to simulate stale wiring.
      const seeded = await client.query<{ job_definition_id: string }>(
        `SELECT job_definition_id FROM kdag.triggers WHERE key = $1`,
        [SEED_KEY]
      );
      const correctDefId = seeded.rows[0].job_definition_id;

      const otherDef = await client.query<{ id: string }>(
        `SELECT id FROM kdag.job_definitions WHERE id != $1 LIMIT 1`,
        [correctDefId]
      );
      if (otherDef.rowCount === 0) {
        // Test DB doesn't have a second definition — skip the FK refresh check.
        return;
      }
      await client.query(
        `UPDATE kdag.triggers SET job_definition_id = $2 WHERE key = $1`,
        [SEED_KEY, otherDef.rows[0].id]
      );

      // Reseed should restore the correct FK wiring.
      await seedTriggers(client);

      const after = await client.query<{ job_definition_id: string }>(
        `SELECT job_definition_id FROM kdag.triggers WHERE key = $1`,
        [SEED_KEY]
      );
      expect(after.rows[0].job_definition_id).toBe(correctDefId);
    });
  });
});
