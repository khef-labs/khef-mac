/**
 * MCP tools for the background task runner.
 * Schedules (cron-driven) + triggers (condition-driven) + stuck-claims + status.
 */

import { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { KhefClient } from "../clients/khef-client.js";
import type { DbClient } from "../clients/db-client.js";
import type { ToolResult } from "../types.js";

function formatSchedule(schedule: any, includeRecentFires = true): string {
  if (!schedule) return "Schedule not found";
  const lines: string[] = [];
  lines.push(`# Schedule: ${schedule.name}`);
  lines.push(`ID: ${schedule.id}`);
  lines.push(`Enabled: ${schedule.enabled}`);
  lines.push(`Cron: \`${schedule.cron_expression}\` (${schedule.timezone})`);
  lines.push(`Next run: ${schedule.next_run_at}`);
  lines.push(`Misfire policy: ${schedule.misfire_policy} (catch_up_max=${schedule.catch_up_max})`);
  lines.push(`Job definition: ${schedule.job_definition_id}`);
  lines.push(`Created: ${schedule.created_at}${schedule.created_by_session_id ? ` (by ${schedule.created_by_session_id})` : ''}`);
  if (schedule.description) {
    lines.push("");
    lines.push(`Description: ${schedule.description}`);
  }
  lines.push("");
  lines.push("## kdag_job_request");
  lines.push("```json");
  lines.push(JSON.stringify(schedule.kdag_job_request, null, 2));
  lines.push("```");
  if (includeRecentFires && Array.isArray(schedule.recent_fires)) {
    lines.push("");
    lines.push(`## Recent fires (${schedule.recent_fires.length})`);
    if (schedule.recent_fires.length === 0) {
      lines.push("_none yet_");
    } else {
      for (const f of schedule.recent_fires) {
        const tail = [
          f.status,
          f.job_id ? `job=${f.job_id}` : null,
          f.run_id ? `run=${f.run_id}` : null,
          f.error ? `error=${f.error}` : null,
        ].filter(Boolean).join(' | ');
        lines.push(`- ${f.occurrence_at} → ${tail}`);
      }
    }
  }
  return lines.join('\n');
}

function formatScheduleList(result: any): string {
  if (!result?.schedules?.length) return "No schedules found.";
  const total = result.pagination?.total_count ?? result.schedules.length;
  const lines: string[] = [`# Schedules (${result.schedules.length} of ${total})`];
  for (const s of result.schedules) {
    const enabled = s.enabled ? '●' : '○';
    lines.push(`- ${enabled} **${s.name}** (\`${s.cron_expression}\` ${s.timezone}) — next ${s.next_run_at} — ${s.misfire_policy}`);
    lines.push(`  id: \`${s.id}\`  definition: \`${s.job_definition_id}\``);
  }
  return lines.join('\n');
}

function formatStuckClaims(result: any): string {
  if (!result?.stuck_claims?.length) return "No stuck claim rows.";
  const lines: string[] = [`# Stuck claim rows (${result.stuck_claims.length})`];
  for (const c of result.stuck_claims) {
    // schedule_fires rows carry schedule_id/occurrence_at; trigger_fires rows
    // carry trigger_id/dedupe_key/debounce_window_start. Branch on source_table
    // so trigger rows aren't printed with undefined fields.
    if (c.source_table === 'trigger_fires') {
      lines.push(
        `- \`${c.id}\` (trigger_fires) trigger=${c.trigger_id} dedupe_key=${c.dedupe_key} window=${c.debounce_window_start} claimed=${c.claimed_at}`
      );
    } else {
      lines.push(
        `- \`${c.id}\` (${c.source_table ?? 'schedule_fires'}) schedule=${c.schedule_id} occurrence=${c.occurrence_at} claimed=${c.claimed_at}`
      );
    }
  }
  return lines.join('\n');
}

function formatRunnerStatus(s: any): string {
  const lines: string[] = ['# Task runner status'];
  lines.push(`Enabled: ${s.enabled}`);
  lines.push(`Interval: ${s.intervalMs}ms`);
  lines.push(`Last tick started: ${s.lastTickStartedAt ?? '(never)'}`);
  lines.push(`Last tick finished: ${s.lastTickFinishedAt ?? '(never)'}`);
  lines.push(`Next tick eta: ${s.nextTickEta ?? '(unknown)'}`);
  lines.push(`Stuck claims: ${s.stuckClaimCount}`);
  if (s.lastTickError) lines.push(`Last tick error: ${s.lastTickError}`);
  if (s.lastTickResult) {
    lines.push('');
    lines.push('## Last tick result');
    for (const [k, v] of Object.entries(s.lastTickResult)) {
      lines.push(`- ${k}: ${v}`);
    }
  }
  return lines.join('\n');
}

function formatTrigger(trigger: any, includeRecentFires = true): string {
  if (!trigger) return "Trigger not found";
  const lines: string[] = [];
  lines.push(`# Trigger: ${trigger.name}`);
  lines.push(`ID: ${trigger.id}`);
  lines.push(`Enabled: ${trigger.enabled}`);
  lines.push(`Condition: ${trigger.condition_type}`);
  lines.push(`Debounce: ${trigger.debounce_seconds}s`);
  lines.push(`Job definition: ${trigger.job_definition_id}`);
  lines.push(`Created: ${trigger.created_at}${trigger.created_by_session_id ? ` (by ${trigger.created_by_session_id})` : ''}`);
  if (trigger.description) {
    lines.push("");
    lines.push(`Description: ${trigger.description}`);
  }
  lines.push("");
  lines.push("## condition_config");
  lines.push("```json");
  lines.push(JSON.stringify(trigger.condition_config, null, 2));
  lines.push("```");
  lines.push("");
  lines.push("## kdag_job_request (template)");
  lines.push("```json");
  lines.push(JSON.stringify(trigger.kdag_job_request, null, 2));
  lines.push("```");
  if (includeRecentFires && Array.isArray(trigger.recent_fires)) {
    lines.push("");
    lines.push(`## Recent fires (${trigger.recent_fires.length})`);
    if (trigger.recent_fires.length === 0) {
      lines.push("_none yet_");
    } else {
      for (const f of trigger.recent_fires) {
        const tail = [
          f.status,
          f.job_id ? `job=${f.job_id}` : null,
          f.error ? `error=${f.error}` : null,
        ].filter(Boolean).join(' | ');
        lines.push(`- ${f.dedupe_key} @ ${f.debounce_window_start} → ${tail}`);
      }
    }
  }
  return lines.join('\n');
}

function formatTriggerList(result: any): string {
  if (!result?.triggers?.length) return "No triggers found.";
  const total = result.pagination?.total_count ?? result.triggers.length;
  const lines: string[] = [`# Triggers (${result.triggers.length} of ${total})`];
  for (const t of result.triggers) {
    const enabled = t.enabled ? '●' : '○';
    lines.push(`- ${enabled} **${t.name}** (${t.condition_type}, debounce ${t.debounce_seconds}s)`);
    lines.push(`  id: \`${t.id}\`  definition: \`${t.job_definition_id}\``);
  }
  return lines.join('\n');
}

function formatEvaluateResult(result: any): string {
  const lines: string[] = [`# Evaluate: ${result.condition_type}`];
  lines.push(`Matches: ${result.match_count} (dry-run — nothing fired)`);
  if (Array.isArray(result.matches) && result.matches.length > 0) {
    lines.push("");
    for (const m of result.matches) {
      lines.push(`- \`${m.dedupe_key}\``);
      if (m.override) lines.push(`  override: ${JSON.stringify(m.override)}`);
    }
  }
  return lines.join('\n');
}

function formatConditionTypes(result: any): string {
  if (!result?.condition_types?.length) return "No condition types registered.";
  const lines: string[] = ["# Condition types"];
  for (const c of result.condition_types) {
    lines.push(`- **${c.type}** — ${c.description}`);
  }
  return lines.join('\n');
}

export const tools: Tool[] = [
  {
    name: "list_schedules",
    description: "List task-runner schedules (kdag.schedules). Supports limit/offset and an enabled filter.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", description: "Page size (default 50, max 200)" },
        offset: { type: "number", description: "Page offset (default 0)" },
        enabled: { type: "boolean", description: "Filter by enabled flag" },
      },
    },
  },
  {
    name: "get_schedule",
    description: "Get a single schedule by id, including the 20 most recent fires.",
    inputSchema: {
      type: "object",
      properties: {
        schedule_id: { type: "string", description: "UUID of the schedule" },
      },
      required: ["schedule_id"],
    },
  },
  {
    name: "create_schedule",
    description:
      "Create a new schedule. Required: name, cron_expression (5-field cron or '@every Nm' for a fixed minute interval), and kdag_job_request (the same body shape POST /api/kdag/job accepts). The job_definition_id is derived from kdag_job_request — do not supply it. Default misfire_policy is 'fire_once'; default catch_up_max is 50. Default enabled=true.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        description: { type: "string" },
        enabled: { type: "boolean" },
        cron_expression: { type: "string", description: "5-field cron or fixed interval, e.g. '@every 55m'" },
        timezone: { type: "string", description: "IANA tz name, default UTC" },
        kdag_job_request: {
          type: "object",
          description: "Body shape accepted by POST /api/kdag/job. Examples: { job_type: 'session_summary', mode: 'incremental', session_id: '<uuid>' } or { definition_key: 'custom', prompt_text: '...' }",
          additionalProperties: true,
        },
        misfire_policy: {
          type: "string",
          enum: ["skip", "fire_once", "catch_up"],
        },
        catch_up_max: { type: "number" },
        created_by_session_id: { type: "string" },
      },
      required: ["name", "cron_expression", "kdag_job_request"],
    },
  },
  {
    name: "update_schedule",
    description:
      "Update a schedule. Only the fields you pass are changed. Enabling a disabled Ping Active Sessions schedule queues an immediate eligibility check and restarts its configured check cadence. If cron_expression or timezone change, next_run_at is recomputed from now. If kdag_job_request changes, job_definition_id is re-derived automatically.",
    inputSchema: {
      type: "object",
      properties: {
        schedule_id: { type: "string" },
        name: { type: "string" },
        description: { type: "string" },
        enabled: { type: "boolean" },
        cron_expression: { type: "string" },
        timezone: { type: "string" },
        kdag_job_request: { type: "object", additionalProperties: true },
        misfire_policy: { type: "string", enum: ["skip", "fire_once", "catch_up"] },
        catch_up_max: { type: "number" },
      },
      required: ["schedule_id"],
    },
  },
  {
    name: "delete_schedule",
    description: "Delete a schedule. Cascades all related kdag.schedule_fires rows.",
    inputSchema: {
      type: "object",
      properties: {
        schedule_id: { type: "string" },
      },
      required: ["schedule_id"],
    },
  },
  {
    name: "run_schedule_now",
    description:
      "Fire a schedule immediately. Inserts a claim row using NOW as occurrence_at, creates the kdag job, and starts a run. Does not advance the schedule's next_run_at (background ticks still own that).",
    inputSchema: {
      type: "object",
      properties: {
        schedule_id: { type: "string" },
      },
      required: ["schedule_id"],
    },
  },
  {
    name: "list_stuck_claims",
    description: "List kdag.schedule_fires rows that have been stuck at status='claimed' longer than 3x the runner interval. Each entry is a hint that the runner crashed mid-fire.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_task_runner_status",
    description: "Get the background task-runner's current status: enabled flag, interval, last tick timing, last tick error, last tick counters, next tick ETA, and stuck-claim count.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "list_triggers",
    description: "List task-runner triggers (kdag.triggers). Supports limit/offset and an enabled filter. Triggers fire a kdag job when a condition evaluator reports a match, debounced per match.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", description: "Page size (default 50, max 200)" },
        offset: { type: "number", description: "Page offset (default 0)" },
        enabled: { type: "boolean", description: "Filter by enabled flag" },
      },
    },
  },
  {
    name: "get_trigger",
    description: "Get a single trigger by id, including the 20 most recent fires.",
    inputSchema: {
      type: "object",
      properties: { trigger_id: { type: "string", description: "UUID of the trigger" } },
      required: ["trigger_id"],
    },
  },
  {
    name: "create_trigger",
    description:
      "Create a new trigger. Required: name, condition_type (use list_condition_types to see options), and kdag_job_request (the request template; the job_definition_id is derived from it — do not supply it). The condition evaluator's per-match override is top-level merged into the template at fire time (e.g. archived_snapshot_count_per_session injects session_id). Default debounce_seconds is 600; default enabled=true.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        description: { type: "string" },
        enabled: { type: "boolean" },
        condition_type: { type: "string", description: "Registered evaluator key — call list_condition_types for the current set (e.g. 'archived_snapshot_count_per_session')" },
        condition_config: {
          type: "object",
          description: "Evaluator-specific config. For archived_snapshot_count_per_session: { scope: 'all'|'session', session_id?, threshold_count }",
          additionalProperties: true,
        },
        debounce_seconds: { type: "number", description: "Min seconds between fires per match (default 600)" },
        kdag_job_request: {
          type: "object",
          description: "Request template, body shape POST /api/kdag/job accepts. e.g. { job_type: 'session_summary', mode: 'incremental' }",
          additionalProperties: true,
        },
        created_by_session_id: { type: "string" },
      },
      required: ["name", "condition_type", "kdag_job_request"],
    },
  },
  {
    name: "update_trigger",
    description: "Update a trigger. Only the fields you pass are changed. If kdag_job_request changes, job_definition_id is re-derived automatically.",
    inputSchema: {
      type: "object",
      properties: {
        trigger_id: { type: "string" },
        name: { type: "string" },
        description: { type: "string" },
        enabled: { type: "boolean" },
        condition_type: { type: "string" },
        condition_config: { type: "object", additionalProperties: true },
        debounce_seconds: { type: "number" },
        kdag_job_request: { type: "object", additionalProperties: true },
      },
      required: ["trigger_id"],
    },
  },
  {
    name: "delete_trigger",
    description: "Delete a trigger. Cascades all related kdag.trigger_fires rows.",
    inputSchema: {
      type: "object",
      properties: { trigger_id: { type: "string" } },
      required: ["trigger_id"],
    },
  },
  {
    name: "evaluate_trigger",
    description: "Dry-run a trigger's condition evaluator and return the matches it WOULD fire, without firing anything. Use to preview what a trigger will do before enabling it.",
    inputSchema: {
      type: "object",
      properties: { trigger_id: { type: "string" } },
      required: ["trigger_id"],
    },
  },
  {
    name: "list_condition_types",
    description: "List the registered trigger condition evaluators (type key + description). Use before create_trigger to pick a condition_type.",
    inputSchema: { type: "object", properties: {} },
  },
];

export async function handleTool(
  name: string, args: Record<string, unknown>, client: KhefClient, _dbClient: DbClient
): Promise<ToolResult | null> {
  switch (name) {
    case "list_schedules": {
      const result = await client.listSchedules({
        limit: args.limit as number | undefined,
        offset: args.offset as number | undefined,
        enabled: args.enabled as boolean | undefined,
      });
      return { content: [{ type: "text", text: formatScheduleList(result) }] };
    }
    case "get_schedule": {
      const result: any = await client.getSchedule(args.schedule_id as string);
      return { content: [{ type: "text", text: formatSchedule(result?.schedule) }] };
    }
    case "create_schedule": {
      const result: any = await client.createSchedule({
        name: args.name as string,
        description: args.description as string | undefined,
        enabled: args.enabled as boolean | undefined,
        cron_expression: args.cron_expression as string,
        timezone: args.timezone as string | undefined,
        kdag_job_request: args.kdag_job_request as Record<string, unknown>,
        misfire_policy: args.misfire_policy as 'skip' | 'fire_once' | 'catch_up' | undefined,
        catch_up_max: args.catch_up_max as number | undefined,
        created_by_session_id: args.created_by_session_id as string | undefined,
      });
      return { content: [{ type: "text", text: formatSchedule(result?.schedule, false) }] };
    }
    case "update_schedule": {
      const { schedule_id, ...rest } = args;
      const result: any = await client.updateSchedule(schedule_id as string, rest);
      return { content: [{ type: "text", text: formatSchedule(result?.schedule, false) }] };
    }
    case "delete_schedule": {
      await client.deleteSchedule(args.schedule_id as string);
      return { content: [{ type: "text", text: `Deleted schedule ${args.schedule_id}` }] };
    }
    case "run_schedule_now": {
      const result: any = await client.runScheduleNow(args.schedule_id as string);
      return {
        content: [{
          type: "text",
          text: `Fired schedule ${args.schedule_id}\nfire_id: ${result?.fire_id}\njob_id: ${result?.job_id}\nrun_id: ${result?.run_id}`,
        }],
      };
    }
    case "list_stuck_claims": {
      const result = await client.listStuckClaims();
      return { content: [{ type: "text", text: formatStuckClaims(result) }] };
    }
    case "get_task_runner_status": {
      const result = await client.getTaskRunnerStatus();
      return { content: [{ type: "text", text: formatRunnerStatus(result) }] };
    }
    case "list_triggers": {
      const result = await client.listTriggers({
        limit: args.limit as number | undefined,
        offset: args.offset as number | undefined,
        enabled: args.enabled as boolean | undefined,
      });
      return { content: [{ type: "text", text: formatTriggerList(result) }] };
    }
    case "get_trigger": {
      const result: any = await client.getTrigger(args.trigger_id as string);
      return { content: [{ type: "text", text: formatTrigger(result?.trigger) }] };
    }
    case "create_trigger": {
      const result: any = await client.createTrigger({
        name: args.name as string,
        description: args.description as string | undefined,
        enabled: args.enabled as boolean | undefined,
        condition_type: args.condition_type as string,
        condition_config: args.condition_config as Record<string, unknown> | undefined,
        debounce_seconds: args.debounce_seconds as number | undefined,
        kdag_job_request: args.kdag_job_request as Record<string, unknown>,
        created_by_session_id: args.created_by_session_id as string | undefined,
      });
      return { content: [{ type: "text", text: formatTrigger(result?.trigger, false) }] };
    }
    case "update_trigger": {
      const { trigger_id, ...rest } = args;
      const result: any = await client.updateTrigger(trigger_id as string, rest);
      return { content: [{ type: "text", text: formatTrigger(result?.trigger, false) }] };
    }
    case "delete_trigger": {
      await client.deleteTrigger(args.trigger_id as string);
      return { content: [{ type: "text", text: `Deleted trigger ${args.trigger_id}` }] };
    }
    case "evaluate_trigger": {
      const result: any = await client.evaluateTrigger(args.trigger_id as string);
      return { content: [{ type: "text", text: formatEvaluateResult(result) }] };
    }
    case "list_condition_types": {
      const result = await client.listConditionTypes();
      return { content: [{ type: "text", text: formatConditionTypes(result) }] };
    }
    default:
      return null;
  }
}
