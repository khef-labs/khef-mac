import { readFileSync, readdirSync, existsSync } from 'fs';
import { join } from 'path';
import { Client } from 'pg';
import * as yaml from 'js-yaml';
import { allowedActionTypesFor } from '../../src/services/task-runner/conditions';

type TriggerSeed = {
  key: string;
  name: string;
  description: string | null;
  enabled: boolean;
  condition_type: string;
  condition_config: Record<string, unknown>;
  debounce_seconds: number;
  action_type: 'kdag_job' | 'notification';
  /** Null for notification triggers. */
  definition_key: string | null;
  /** Null for notification triggers. */
  kdag_job_request: Record<string, unknown> | null;
  notify_on_completion: boolean;
};

function loadTriggerSeeds(): TriggerSeed[] {
  const dir = join(__dirname, 'triggers');
  if (!existsSync(dir)) return [];

  const files = readdirSync(dir).filter(f => f.endsWith('.md')).sort();
  const seeds: TriggerSeed[] = [];

  for (const file of files) {
    const raw = readFileSync(join(dir, file), 'utf-8');
    const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!match) {
      throw new Error(`Missing YAML frontmatter in trigger seed ${file}`);
    }
    const meta = yaml.load(match[1]) as Record<string, any>;

    const actionType: 'kdag_job' | 'notification' = meta.action_type === 'notification' ? 'notification' : 'kdag_job';

    const missing: string[] = [];
    if (!meta.key) missing.push('key');
    if (!meta.name) missing.push('name');
    if (!meta.condition_type) missing.push('condition_type');
    // Job wiring is required only for kdag_job triggers; notification (advisory)
    // triggers have no job.
    if (actionType === 'kdag_job') {
      if (!meta.definition_key) missing.push('definition_key');
      if (!meta.kdag_job_request) missing.push('kdag_job_request');
    }
    if (missing.length > 0) {
      throw new Error(`Missing required fields ${missing.join(', ')} in trigger seed ${file}`);
    }
    if (actionType === 'notification' && (meta.definition_key || meta.kdag_job_request)) {
      throw new Error(`notification trigger seed ${file} must not set definition_key or kdag_job_request`);
    }
    // The evaluator must support this action type (e.g. notification requires an
    // evaluator that emits notification payloads). An unknown condition_type
    // yields an empty allowed set → fail loud here rather than seed a trigger
    // that can never raise a bell.
    const allowed = allowedActionTypesFor(meta.condition_type);
    if (!allowed.includes(actionType)) {
      throw new Error(
        `trigger seed ${file}: condition_type '${meta.condition_type}' does not support action_type '${actionType}' (supports: ${allowed.join(', ') || 'unknown condition_type'})`
      );
    }

    seeds.push({
      key: meta.key,
      name: meta.name,
      description: meta.description || null,
      enabled: meta.enabled === true,
      condition_type: meta.condition_type,
      condition_config: meta.condition_config || {},
      debounce_seconds: typeof meta.debounce_seconds === 'number' ? meta.debounce_seconds : 600,
      action_type: actionType,
      definition_key: actionType === 'kdag_job' ? meta.definition_key : null,
      kdag_job_request: actionType === 'kdag_job' ? meta.kdag_job_request : null,
      // Default true when the seed file omits the field — matches the column default
      // and the principle that opting in to a trigger should opt in to its alerts.
      notify_on_completion: meta.notify_on_completion !== false,
    });
  }
  return seeds;
}

/**
 * Seed built-in task-runner triggers from db/seed/triggers/*.md.
 *
 * Must run AFTER seedDefinitions — each seed's `definition_key` is resolved to a
 * kdag.job_definitions id. Upserts on `key`:
 *   - new key  -> INSERT with all seed fields
 *   - existing -> UPDATE only the seed-owned identity / documentation / wiring
 *                 fields: name, description, condition_type, job_definition_id.
 *                 PRESERVE all user-owned runtime tuning fields: condition_config,
 *                 debounce_seconds, kdag_job_request, enabled, notify_on_completion.
 *
 * Why: the TriggersPage exposes condition_config / debounce / request as
 * user-editable via PATCH /api/task-runner/triggers/:id. If the UI lets the
 * user tune a field, the seeder must not silently undo that tuning on reseed.
 *
 * To evolve runtime fields on existing installs (new required key, deprecated
 * default, renamed field), ship a targeted SQL migration with a predicate that
 * only touches rows the user hasn't tuned. See decision memory
 * `trigger-reseed-preservation-policy` for the full policy and migration templates.
 */
export async function seedTriggers(client: Client): Promise<void> {
  const seeds = loadTriggerSeeds();
  if (seeds.length === 0) return;

  console.log(`\nSeeding ${seeds.length} kdag trigger(s)...`);

  for (const seed of seeds) {
    // kdag_job triggers resolve their definition; notification triggers have none.
    let definitionId: string | null = null;
    if (seed.action_type === 'kdag_job') {
      const def = await client.query<{ id: string }>(
        'SELECT id FROM kdag.job_definitions WHERE key = $1',
        [seed.definition_key]
      );
      if (def.rows.length === 0) {
        console.log(`- ${seed.key} (skipped — definition '${seed.definition_key}' not found)`);
        continue;
      }
      definitionId = def.rows[0].id;
    }

    const existing = await client.query<{ id: string; action_type: string }>(
      'SELECT id, action_type FROM kdag.triggers WHERE key = $1',
      [seed.key]
    );

    if (existing.rows.length > 0) {
      // Preserve user-tuned runtime fields (condition_config, debounce_seconds,
      // kdag_job_request, enabled, notify_on_completion). Only refresh
      // seed-owned identity/documentation/wiring from the seed file.
      // See decision memory trigger-reseed-preservation-policy for the why.
      //
      // action_type is identity (seed-owned, not runtime-tunable) so it is
      // refreshed. The action-shape CHECK requires the job columns move WITH it:
      //   - action_type unchanged & both kdag_job  -> preserve user-tuned request
      //     (don't touch kdag_job_request; refresh job_definition_id from seed)
      //   - changed TO kdag_job                     -> set request + definition from seed
      //   - any -> notification                     -> NULL out request + definition
      // Preserving a stale kdag_job_request across a flip would violate the CHECK.
      const row = existing.rows[0];
      const actionChanged = row.action_type !== seed.action_type;
      if (seed.action_type === 'notification') {
        await client.query(
          `UPDATE kdag.triggers
              SET name = $2, description = $3, condition_type = $4,
                  action_type = 'notification',
                  job_definition_id = NULL,
                  kdag_job_request = NULL,
                  updated_at = NOW()
            WHERE id = $1`,
          [row.id, seed.name, seed.description, seed.condition_type]
        );
      } else if (actionChanged) {
        // Flipped notification -> kdag_job: the row has no request to preserve,
        // so seed both job columns from the seed file.
        await client.query(
          `UPDATE kdag.triggers
              SET name = $2, description = $3, condition_type = $4,
                  action_type = 'kdag_job',
                  job_definition_id = $5,
                  kdag_job_request = $6::jsonb,
                  updated_at = NOW()
            WHERE id = $1`,
          [
            row.id, seed.name, seed.description, seed.condition_type,
            definitionId, JSON.stringify(seed.kdag_job_request),
          ]
        );
      } else {
        // Stayed kdag_job: preserve the user-tuned kdag_job_request; refresh
        // only seed-owned identity/wiring (incl. job_definition_id).
        await client.query(
          `UPDATE kdag.triggers
              SET name = $2, description = $3, condition_type = $4,
                  action_type = 'kdag_job',
                  job_definition_id = $5,
                  updated_at = NOW()
            WHERE id = $1`,
          [row.id, seed.name, seed.description, seed.condition_type, definitionId]
        );
      }
      console.log(`✓ ${seed.key} (updated: seed-owned fields refreshed; runtime tuning preserved)`);
    } else {
      await client.query(
        `INSERT INTO kdag.triggers
           (key, name, description, enabled, condition_type, condition_config,
            debounce_seconds, action_type, job_definition_id, kdag_job_request, notify_on_completion)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10::jsonb, $11)`,
        [
          seed.key, seed.name, seed.description, seed.enabled, seed.condition_type,
          JSON.stringify(seed.condition_config), seed.debounce_seconds,
          seed.action_type, definitionId,
          seed.kdag_job_request ? JSON.stringify(seed.kdag_job_request) : null,
          seed.notify_on_completion,
        ]
      );
      console.log(`✓ ${seed.key} (created)`);
    }
  }
}
