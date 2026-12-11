import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { Client } from 'pg';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import statsRoutes from '../../src/routes/stats';
import {
  SESSION_PATHS,
  parseClaudeSession,
  parseCodexSession,
  syncAssistantSessions,
  syncOneSessionFile,
  upsertSession,
} from '../../src/services/session-sync';
import { clearSettingsCache } from '../../src/services/settings';
import { checkDailyUsage } from '../../src/services/usage-watcher';
import { getTodayUsage } from '../../src/services/usage';
import { recordKdagPromptUsage } from '../../src/services/kdag-executor';
import { clearNotification, getNotification, listNotifications, raiseNotification } from '../../src/services/notifications';

const SESSION_UUID = '00000000-0000-7000-8000-b875a9442ef5';
const OLD_SESSION_UUID = '00000000-0000-7000-8000-8acbc68fdddd';
const CODEX_SESSION_UUID = '00000000-0000-7000-8000-55e63bf6c623';
const KDAG_USAGE_UUID = '00000000-0000-7000-8000-2aa48dc57c4c';

function assistantTurn(timestamp: string, input: number, output: number): string {
  return JSON.stringify({
    timestamp,
    type: 'assistant',
    message: {
      model: 'claude-fable-5',
      content: [{ type: 'text', text: `turn ${timestamp}` }],
      usage: {
        input_tokens: input,
        output_tokens: output,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
    },
  });
}

describe('session_usage_daily', () => {
  let client: Client;
  let app: FastifyInstance;
  let assistantId: string;
  let codexAssistantId: string;
  let tempDir: string;
  let filePath: string;
  let originalClaudePath: string;

  beforeAll(async () => {
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    const assistant = await client.query<{ id: string }>("SELECT id FROM assistants WHERE handle = 'claude-code'");
    assistantId = assistant.rows[0].id;
    const codexAssistant = await client.query<{ id: string }>("SELECT id FROM assistants WHERE handle = 'codex-cli'");
    codexAssistantId = codexAssistant.rows[0].id;
    app = Fastify();
    app.register(statsRoutes, { prefix: '/api/stats' });
    await app.ready();

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'khef-usage-daily-'));
    filePath = path.join(tempDir, `${SESSION_UUID}.jsonl`);
    originalClaudePath = SESSION_PATHS['claude-code'].basePath;
    SESSION_PATHS['claude-code'].basePath = tempDir;
  });

  afterAll(async () => {
    SESSION_PATHS['claude-code'].basePath = originalClaudePath;
    fs.rmSync(tempDir, { recursive: true, force: true });
    await client.query('DELETE FROM sessions WHERE id = ANY($1::text[])', [[SESSION_UUID, OLD_SESSION_UUID, CODEX_SESSION_UUID]]);
    await client.query('DELETE FROM kdag.prompt_usage WHERE id = $1', [KDAG_USAGE_UUID]);
    await app.close();
    await client.end();
  });

  beforeEach(async () => {
    await client.query('DELETE FROM sessions WHERE id = ANY($1::text[])', [[SESSION_UUID, OLD_SESSION_UUID, CODEX_SESSION_UUID]]);
    await client.query('DELETE FROM kdag.prompt_usage WHERE id = $1', [KDAG_USAGE_UUID]);
    fs.rmSync(path.join(tempDir, 'project'), { recursive: true, force: true });
    // Upsert rather than UPDATE: a plain UPDATE is a silent no-op when another
    // suite has truncated `settings`, leaving the seeded defaults in place and
    // failing this suite with a confusing spend/percent mismatch.
    await client.query(`
      INSERT INTO settings (key, value, value_type) VALUES
        ('usage.timezone', 'UTC', 'string'),
        ('usage.dailyLimitUsd', '250', 'number'),
        ('usage.warnPercent', '85', 'number'),
        ('usage.bellEnabled', 'true', 'boolean'),
        ('usage.codex.dailyLimitUsd', '0', 'number'),
        ('usage.codex.dailyWarnPercent', '85', 'number'),
        ('usage.codex.quotaWarnPercent', '85', 'number'),
        ('usage.codex.bellEnabled', 'true', 'boolean')
      ON CONFLICT (key) DO UPDATE SET
        value = EXCLUDED.value,
        value_type = EXCLUDED.value_type
    `);
    clearSettingsCache();
    for (const notification of listNotifications({ includeDismissed: true })) clearNotification(notification.id);
  });

  it('replaces buckets on full parse and adds only appended tail usage', async () => {
    fs.writeFileSync(filePath, [
      assistantTurn('2026-08-24T23:30:00Z', 1_000, 100),
      assistantTurn('2026-08-25T00:30:00Z', 2_000, 200),
    ].join('\n') + '\n');

    const first = await syncOneSessionFile(filePath, new Map());
    expect(first?.isNew).toBe(true);

    fs.appendFileSync(filePath, assistantTurn('2026-08-25T01:30:00Z', 3_000, 300) + '\n');
    const tail = await syncOneSessionFile(filePath, new Map());
    expect(tail?.tokenInputDelta).toBe(3_000);

    const session = await client.query<{ id: string; total_input_tokens: string; total_output_tokens: string }>(
      'SELECT id, total_input_tokens::text, total_output_tokens::text FROM sessions WHERE id = $1',
      [SESSION_UUID],
    );
    const daily = await client.query<{ input: string; output: string }>(
      'SELECT SUM(input_tokens)::text AS input, SUM(output_tokens)::text AS output FROM session_usage_daily WHERE session_id = $1',
      [session.rows[0].id],
    );
    expect(daily.rows[0]).toEqual({ input: session.rows[0].total_input_tokens, output: session.rows[0].total_output_tokens });

    // A force-style full parse replaces existing buckets instead of doubling them.
    const parsed = await parseClaudeSession(filePath, { usageTimezone: 'UTC' });
    await upsertSession(assistantId, parsed, null);
    const afterFull = await client.query<{ input: string }>(
      'SELECT SUM(input_tokens)::text AS input FROM session_usage_daily WHERE session_id = $1',
      [session.rows[0].id],
    );
    expect(afterFull.rows[0].input).toBe('6000');
  });

  it('keeps malformed timestamps from aborting session sync', async () => {
    fs.writeFileSync(filePath, assistantTurn('not-a-date', 1_000, 100) + '\n');
    const expectedDay = fs.statSync(filePath).mtime.toISOString().slice(0, 10);

    const result = await syncOneSessionFile(filePath, new Map());
    expect(result?.isNew).toBe(true);

    const daily = await client.query<{ day: string; input_tokens: string }>(
      `SELECT d.day::text, d.input_tokens::text
       FROM session_usage_daily d
       JOIN sessions s ON s.id = d.session_id
       WHERE s.id = $1`,
      [SESSION_UUID],
    );
    expect(daily.rows).toEqual([{ day: expectedDay, input_tokens: '1000' }]);
  });

  it('normalizes Codex cached input and exposes the newest provider quota', async () => {
    // checkDailyUsage() below always checks against the real wall clock, so
    // resets_at must stay in the future relative to both real time and the
    // fixed clock passed to getTodayUsage().
    const usageNow = new Date('2026-08-25T13:00:00Z');
    const providerResetsAt = Math.floor(Math.max(Date.now(), usageNow.getTime()) / 1000)
      + 30 * 24 * 60 * 60;
    const codexPath = path.join(tempDir, `rollout-2026-08-25T12-00-00-${CODEX_SESSION_UUID}.jsonl`);
    fs.writeFileSync(codexPath, [
      JSON.stringify({
        timestamp: '2026-08-25T12:00:00.000Z',
        type: 'session_meta',
        payload: { id: CODEX_SESSION_UUID, timestamp: '2026-08-25T12:00:00.000Z' },
      }),
      JSON.stringify({
        timestamp: '2026-08-25T12:00:01.000Z',
        type: 'turn_context',
        payload: { model: 'gpt-5.3-codex' },
      }),
      JSON.stringify({
        timestamp: '2026-08-25T12:00:02.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 23286,
              cached_input_tokens: 11008,
              cache_write_input_tokens: 7,
              output_tokens: 85,
              reasoning_output_tokens: 19,
              total_tokens: 23371,
            },
            last_token_usage: {
              input_tokens: 23286,
              cached_input_tokens: 11008,
              cache_write_input_tokens: 7,
              output_tokens: 85,
              reasoning_output_tokens: 19,
              total_tokens: 23371,
            },
          },
          rate_limits: {
            primary: { used_percent: 42.5, window_minutes: 10080, resets_at: providerResetsAt },
            secondary: null,
            plan_type: 'plus',
            spend_control_reached: false,
            credits: { has_credits: false, unlimited: false, balance: '0' },
          },
        },
      }),
    ].join('\n') + '\n');

    const parsed = await parseCodexSession(codexPath, { usageTimezone: 'UTC' });
    await upsertSession(codexAssistantId, parsed, null);

    const session = await client.query<{
      total_input_tokens: string;
      total_cache_read_tokens: string;
      total_cache_creation_tokens: string;
      provider_rate_limits_at: string;
    }>(`
      SELECT total_input_tokens::text, total_cache_read_tokens::text,
             total_cache_creation_tokens::text, provider_rate_limits_at::text
      FROM sessions WHERE id = $1
    `, [CODEX_SESSION_UUID]);
    expect(session.rows[0]).toMatchObject({
      total_input_tokens: '12271',
      total_cache_read_tokens: '11008',
      total_cache_creation_tokens: '7',
    });

    const usage = await getTodayUsage(usageNow, 'codex-cli');
    expect(usage.assistant).toBe('codex-cli');
    expect(usage.provider_quota).toMatchObject({
      primary: { used_percent: 42.5, window_minutes: 10080 },
      plan_type: 'plus',
    });
    expect(usage.by_model).toEqual([
      expect.objectContaining({
        model: 'gpt-5.3-codex',
        input_tokens: 12271,
        cache_read_tokens: 11008,
        output_tokens: 85,
      }),
    ]);
    expect(usage.top_sessions).toEqual(expect.arrayContaining([
      expect.objectContaining({ cache_hit_rate: 11008 / (12271 + 11008 + 7), estimated_cost_complete: true }),
    ]));
    expect(usage.estimated_cost_complete).toBe(true);

    await client.query('UPDATE session_usage_daily SET model = $1 WHERE session_id = $2',
      ['gpt-6-sol', CODEX_SESSION_UUID]);
    const unpricedUsage = await getTodayUsage(usageNow, 'codex-cli');
    expect(unpricedUsage.top_sessions).toEqual(expect.arrayContaining([
      expect.objectContaining({ cache_hit_rate: 11008 / (12271 + 11008 + 7), estimated_cost_complete: false }),
    ]));

    await client.query("UPDATE settings SET value = '40' WHERE key = 'usage.codex.quotaWarnPercent'");
    clearSettingsCache();
    await checkDailyUsage();
    expect(getNotification(`usage.quota.codex-cli.${providerResetsAt}`)).toMatchObject({
      severity: 'warning',
      meta: { assistant: 'codex-cli', metric: 'provider-quota' },
    });
  });

  it('includes KDAG prompt cache usage in daily and history totals without adding a session row', async () => {
    await client.query(
      `INSERT INTO kdag.prompt_usage
         (id, assistant_handle, model, input_tokens, output_tokens, cache_creation_tokens,
          cache_read_tokens, recorded_at)
       VALUES ($1, 'claude-code', 'claude-sonnet-4-6', 5, 20, 10, 90, '2026-08-25T12:00:00Z')`,
      [KDAG_USAGE_UUID],
    );

    const today = await getTodayUsage(new Date('2026-08-25T13:00:00Z'));
    expect(today.by_model).toEqual([
      expect.objectContaining({ model: 'claude-sonnet-4-6', cache_read_tokens: 90, cache_creation_tokens: 10 }),
    ]);
    expect(today.top_sessions).toEqual([]);

    const response = await app.inject({
      method: 'GET',
      url: '/api/stats/usage?assistant=claude-code&since=2026-08-25T00:00:00Z&until=2026-08-26T00:00:00Z',
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      total_sessions: 0,
      total_cache_read_tokens: 90,
      total_cache_creation_tokens: 10,
      cache_hit_rate: 0.86,
      by_model: [expect.objectContaining({ model: 'claude-sonnet-4-6' })],
    });
  });

  it('records a KDAG Claude call once with its served model usage', async () => {
    const job = await client.query<{ id: string }>(`
      INSERT INTO kdag.jobs (job_type_id, assistant_id, definition_id)
      SELECT jt.id, a.id, d.id
      FROM kdag.job_types jt, assistants a, kdag.job_definitions d
      WHERE jt.key = 'custom' AND a.handle = 'claude-code' AND d.key = 'custom'
      RETURNING id
    `);
    const run = await client.query<{ id: string }>(
      'INSERT INTO kdag.job_runs (job_id) VALUES ($1) RETURNING id', [job.rows[0].id],
    );
    try {
      await recordKdagPromptUsage(run.rows[0].id, [{
        model: 'claude-sonnet-4-6', input_tokens: 5, output_tokens: 20,
        cache_creation_tokens: 10, cache_read_tokens: 90,
      }]);
      const usage = await client.query<{
        assistant_handle: string; model: string; cache_creation_tokens: string; cache_read_tokens: string;
      }>(
        `SELECT assistant_handle, model, cache_creation_tokens::text, cache_read_tokens::text
         FROM kdag.prompt_usage WHERE job_run_id = $1`, [run.rows[0].id],
      );
      expect(usage.rows).toEqual([{
        assistant_handle: 'claude-code', model: 'claude-sonnet-4-6',
        cache_creation_tokens: '10', cache_read_tokens: '90',
      }]);
    } finally {
      await client.query('DELETE FROM kdag.jobs WHERE id = $1', [job.rows[0].id]);
    }
  });

  it('includes yesterday hour 23 in the midnight trailing-hour burn rate', async () => {
    fs.writeFileSync(filePath, [
      assistantTurn('2026-08-24T23:30:00Z', 0, 600_000), // $30
      assistantTurn('2026-08-25T00:05:00Z', 0, 40_000),  // $2
    ].join('\n') + '\n');
    await syncOneSessionFile(filePath, new Map());
    await client.query(
      `INSERT INTO kdag.prompt_usage (id, assistant_handle, model, output_tokens, recorded_at)
       VALUES ($1, 'claude-code', 'claude-fable-5', 200000, '2026-08-24T23:40:00Z')`,
      [KDAG_USAGE_UUID],
    );

    const usage = await getTodayUsage(new Date('2026-08-25T00:10:00Z'));
    expect(usage.spend_usd).toBe(2);
    expect(usage.burn_rate_usd_per_hour).toBe(35.33);
    expect(usage.starts_at).toBe('2026-08-25T00:00:00+00:00');
    expect(usage.resets_at).toBe('2026-08-26T00:00:00+00:00');
  });

  it('rejects unsupported usage assistants', async () => {
    const today = await app.inject({ method: 'GET', url: '/api/stats/usage/today?assistant=gemini' });
    const history = await app.inject({ method: 'GET', url: '/api/stats/usage?assistant=gemini' });
    expect(today.statusCode).toBe(400);
    expect(history.statusCode).toBe(400);
  });

  it('limits a forced backfill to files modified at or after the cutoff', async () => {
    const projectDir = path.join(tempDir, 'project');
    fs.mkdirSync(projectDir);
    const recentFilePath = path.join(projectDir, `${SESSION_UUID}.jsonl`);
    const oldFilePath = path.join(projectDir, `${OLD_SESSION_UUID}.jsonl`);
    fs.writeFileSync(recentFilePath, assistantTurn('2026-08-25T12:00:00Z', 1_000, 100) + '\n');
    fs.writeFileSync(oldFilePath, assistantTurn('2026-06-01T12:00:00Z', 2_000, 200) + '\n');
    fs.utimesSync(recentFilePath, new Date('2026-08-25T12:00:00Z'), new Date('2026-08-25T12:00:00Z'));
    fs.utimesSync(oldFilePath, new Date('2026-06-01T12:00:00Z'), new Date('2026-06-01T12:00:00Z'));

    const result = await syncAssistantSessions('claude-code', new Map(), {
      force: true,
      modifiedSince: new Date('2026-07-26T00:00:00Z'),
    });

    expect(result).toMatchObject({ synced: 1, skipped: 1, errors: 0 });
    const sessions = await client.query<{ id: string }>(
      'SELECT id FROM sessions WHERE id = ANY($1::text[]) ORDER BY id',
      [[SESSION_UUID, OLD_SESSION_UUID]],
    );
    expect(sessions.rows).toEqual([{ id: SESSION_UUID }]);
  });

  it('returns today spend and raises each daily threshold once', async () => {
    const day = new Date().toISOString().slice(0, 10);
    fs.writeFileSync(filePath, assistantTurn(`${day}T12:00:00Z`, 0, 17_000) + '\n');
    await syncOneSessionFile(filePath, new Map());

    await client.query("UPDATE settings SET value = '1' WHERE key = 'usage.dailyLimitUsd'");
    clearSettingsCache();

    const response = await app.inject({ method: 'GET', url: '/api/stats/usage/today' });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.spend_usd).toBe(0.85);
    expect(body.percent).toBe(85);
    expect(body.by_hour).toHaveLength(24);

    await checkDailyUsage();
    const id = `usage.daily.claude-code.${day}`;
    const first = getNotification(id);
    expect(first).toMatchObject({ alert_key: `warn:${day}`, severity: 'warning' });
    const notifiedAt = first?.notified_at;
    await checkDailyUsage();
    expect(getNotification(id)?.notified_at).toBe(notifiedAt);

    await client.query(
      `UPDATE session_usage_daily d
       SET output_tokens = 20000
       FROM sessions s
       WHERE d.session_id = s.id AND s.id = $1`,
      [SESSION_UUID],
    );
    await checkDailyUsage();
    expect(getNotification(id)).toMatchObject({ alert_key: `limit:${day}`, severity: 'error' });
  });

  it('disabling Codex notifications does not clear Claude notifications', async () => {
    const day = new Date().toISOString().slice(0, 10);
    const claudeId = `usage.daily.claude-code.${day}`;
    const codexId = `usage.daily.codex-cli.${day}`;
    raiseNotification({ id: claudeId, kind: 'usage.daily', title: 'Claude', meta: { assistant: 'claude-code', day } });
    raiseNotification({ id: codexId, kind: 'usage.daily', title: 'Codex', meta: { assistant: 'codex-cli', day } });
    await client.query("UPDATE settings SET value = 'false' WHERE key = 'usage.codex.bellEnabled'");
    clearSettingsCache();

    await checkDailyUsage();

    expect(getNotification(claudeId)).toBeDefined();
    expect(getNotification(codexId)).toBeUndefined();
  });
});
