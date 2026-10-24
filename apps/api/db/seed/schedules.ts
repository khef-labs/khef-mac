import { readFileSync, readdirSync, existsSync } from 'fs';
import { join } from 'path';
import { Client } from 'pg';
import * as yaml from 'js-yaml';
import { computeNext, validateCron } from '../../src/services/task-runner/cron';

type ScheduleSeed = {
  id: string;
  name: string;
  description: string | null;
  enabled: boolean;
  cron_expression: string;
  timezone: string;
  definition_key: string;
  kdag_job_request: Record<string, unknown>;
  misfire_policy: 'skip' | 'fire_once' | 'catch_up';
  catch_up_max: number;
};

function loadScheduleSeeds(): ScheduleSeed[] {
  const dir = join(__dirname, 'schedules');
  if (!existsSync(dir)) return [];

  return readdirSync(dir).filter(file => file.endsWith('.md')).sort().map(file => {
    const raw = readFileSync(join(dir, file), 'utf-8');
    const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!match) throw new Error(`Missing YAML frontmatter in schedule seed ${file}`);
    const meta = yaml.load(match[1]) as Record<string, unknown>;
    const required = ['id', 'name', 'cron_expression', 'definition_key', 'kdag_job_request'];
    const missing = required.filter(key => !meta?.[key]);
    if (missing.length) throw new Error(`Missing required fields ${missing.join(', ')} in schedule seed ${file}`);
    if (typeof meta.kdag_job_request !== 'object' || Array.isArray(meta.kdag_job_request)) {
      throw new Error(`kdag_job_request must be an object in schedule seed ${file}`);
    }
    const cron = String(meta.cron_expression);
    const timezone = String(meta.timezone || 'UTC');
    const valid = validateCron(cron, timezone);
    if (!valid.ok) throw new Error(`Invalid schedule expression in ${file}: ${valid.error}`);
    const misfire = meta.misfire_policy || 'fire_once';
    if (misfire !== 'skip' && misfire !== 'fire_once' && misfire !== 'catch_up') {
      throw new Error(`Invalid misfire_policy in schedule seed ${file}`);
    }
    const catchUpMax = meta.catch_up_max ?? 50;
    if (!Number.isInteger(catchUpMax) || Number(catchUpMax) <= 0) {
      throw new Error(`Invalid catch_up_max in schedule seed ${file}`);
    }
    if ((meta.kdag_job_request as Record<string, unknown>).definition_key !== meta.definition_key) {
      throw new Error(`definition_key mismatch in schedule seed ${file}`);
    }
    return {
      id: String(meta.id),
      name: String(meta.name),
      description: meta.description ? String(meta.description) : null,
      enabled: meta.enabled !== false,
      cron_expression: cron,
      timezone,
      definition_key: String(meta.definition_key),
      kdag_job_request: meta.kdag_job_request as Record<string, unknown>,
      misfire_policy: misfire,
      catch_up_max: Number(catchUpMax),
    };
  });
}

/** Create built-in schedules once; all UI-editable fields belong to the installation afterward. */
export async function seedSchedules(client: Client): Promise<void> {
  const seeds = loadScheduleSeeds();
  if (!seeds.length) return;
  console.log(`\nSeeding ${seeds.length} kdag schedule(s)...`);

  for (const seed of seeds) {
    const definition = await client.query<{ id: string }>(
      'SELECT id FROM kdag.job_definitions WHERE key = $1',
      [seed.definition_key]
    );
    if (!definition.rows.length) {
      throw new Error(`Schedule '${seed.name}' requires missing definition '${seed.definition_key}'`);
    }
    const nextRunAt = computeNext(seed.cron_expression, seed.timezone, new Date());
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO kdag.schedules
         (id, name, description, enabled, cron_expression, timezone, job_definition_id,
          kdag_job_request, next_run_at, misfire_policy, catch_up_max)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11)
       ON CONFLICT (id) DO NOTHING
       RETURNING id`,
      [
        seed.id, seed.name, seed.description, seed.enabled, seed.cron_expression,
        seed.timezone, definition.rows[0].id, JSON.stringify(seed.kdag_job_request),
        nextRunAt, seed.misfire_policy, seed.catch_up_max,
      ]
    );
    console.log(`✓ ${seed.name} (${inserted.rows.length ? 'created' : 'existing; local settings preserved'})`);
  }
}
