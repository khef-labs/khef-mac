---
name: create-kdag-job
description: This skill should be used for ANY kdag, job definition, or pipeline question — including "create a kdag job", "run a kdag job", "build a pipeline", "create a job definition", "new kdag definition", "how does the executor work", "step timeout", "map_reduce behavior", "synthesis", "batch_delay_ms", "retry semantics", "job inputs", "step wiring", or any question about the session-summary / custom / slack-channel-sync definitions. Load this skill whenever the conversation touches kdag internals, even for read-only questions, before reaching for the codebase.
---

# Kdag Reference

Authoritative guide for kdag pipeline definitions, jobs, and executor internals. Kdag is a definition-driven pipeline orchestration system — definitions declare reusable multi-step pipelines, jobs execute them asynchronously via a worker pool.

For Claude artifact or Claude Doc imports, use the dedicated [import-claude-artifact skill](../import-claude-artifact/SKILL.md). It handles source retrieval, embedded diagrams/widgets, the existing import job, and visual verification. Load this general reference only when the request also needs pipeline design or executor troubleshooting.

## Before Starting

Fetch the authoritative kdag reference memory for full technical details:

```
get_memory_by_handle(handle: "ctx-kdag-pipeline-system", project_id: "user")
```

Do NOT explore the codebase for kdag context — the memory is self-contained.

## Mental Model

Understand the separation between reasoning and execution layers:

| Layer | Step Types | Can Do | Cannot Do |
|-------|-----------|--------|-----------|
| Reasoning | `prompt`, `map_reduce` | Text analysis, generation, summarization | API calls, file I/O, DB queries, MCP tools |
| Execution | `code` | API calls, file transforms, validation, side effects | LLM reasoning (no model access) |

Common pattern: `prompt` composes a plan -> `code` executes it -> `prompt` analyzes results.

## Creating a Definition

### 1. Check Existing Input Types

```
list_kdag_input_types()
```

Built-in types: `prompt`, `chunk_prompt`, `system_prompt`, `transcript`, `existing_summary`. Register custom types first if needed via `create_kdag_input_type`.

### 2. Choose Creation Method

**Via seed file** (preferred for persistent definitions):

Create `apps/api/db/seed/definitions/<key>.md` with YAML frontmatter:

```yaml
---
key: my-pipeline
name: My Pipeline
description: What this pipeline does
is_system: false
inputs:
  - type: prompt
    required: true
    description: Content to process
steps:
  - key: analyze
    name: Analyze Input
    step_type: prompt
    input_source: job_input
    input_config:
      input_type: prompt
    timeout_ms: 120000
---
```

Run `npm run db:seed` to upsert. The body after frontmatter is ignored — all config lives in frontmatter.

**Via MCP tool** (for ad-hoc definitions):

```
create_job_definition(key: "my-pipeline", name: "My Pipeline", steps: [...], inputs: [...])
```

### 3. Wire Step Inputs

Each step declares where its input comes from:

| Source | Config | Use When |
|--------|--------|----------|
| `job_input` | `{ input_type: "prompt" }` | First step reading from job inputs |
| `previous_step` | `{ step_key: "analyze" }` | Chaining step output to next step |
| `template` | `{ template: "{{job_input.prompt}}\n\n{{step.analyze}}" }` | Composing from multiple sources |

Template placeholders: `{{job_input.TYPE}}`, `{{step.STEP_KEY}}`.

### 4. Configure Step Types

**prompt** — Single LLM call. Set `prompt_handle` for a DB-stored prompt template, or rely on the `prompt` job input as fallback. The `input_source` controls the data sent to the LLM; the prompt instruction comes separately. Optional size gate: `config.max_input_chars` skips the call when the resolved input is longer than that, recording the step as `completed` with `metadata.skipped = true` and passing through the output of `config.passthrough_step` (default: the previous step). The session-summary `verify` step uses this so a whole-transcript fact-check is skipped for large sessions.

**map_reduce** — Fan-out/fan-in for large inputs. Key config:
- `chunk_size` (default 50000), `threshold` (default 100000, set 0 to always split)
- `split_mode` — `"csv_row"` for CSV-aware splitting with header preservation, `"line"` for line-based splitting (default: paragraph-based splitting on `\n\n`)
- `batch_size` — number of rows/lines per batch when `split_mode` is `"csv_row"` or `"line"` (default: 1). For csv_row, each batch gets the CSV header prepended
- `batch_prompt_handle` for chunk processing, `merge_template` for assembly
- `skip_synthesis: true` to concatenate without final LLM call
- `batch_delay_ms` for rate-limit pacing between chunks

**CSV row splitting example** — process each row of a CSV individually:

```yaml
steps:
  - key: process
    name: Process CSV Rows
    step_type: map_reduce
    input_source: job_input
    input_config:
      input_type: prompt
    config:
      split_mode: csv_row
      batch_size: 1
      threshold: 0
      skip_synthesis: true
inputs:
  - type: prompt
    required: true
    description: CSV data to process
  - type: chunk_prompt
    required: true
    description: Prompt for processing each row
```

With `split_mode: csv_row`, the CSV header is automatically prepended to each batch. Set `threshold: 0` to always split (even small inputs). The `chunk_prompt` job input provides the per-row instruction. Each batch receives valid CSV: header + N data rows (controlled by `batch_size`).

**code** — Subprocess execution. Config: `script_path` (relative to project root). Place scripts at `apps/api/scripts/kdag/<name>.ts`. Read stdin according to the wired input's format and write the result to stdout as JSON. Only parse JSON when the script expects it; strip markdown fences first when parsing JSON from prior LLM output. Raw HTML inputs, such as `import-claude-artifact`, must pass through unchanged. `KDAG_JOB_ID` identifies the owning job when the script needs additional options from its immutable inputs.

### 5. Per-Step Agent and Model Overrides

Each step can target a different backend and model:

```yaml
- key: classify
  assistant_handle: gemini
  model: gemini-2.5-flash
  config:
    use_google_search: true
- key: refine
  assistant_handle: claude-code
  model: claude-opus-4-7
```

Available backends: `claude-code`, `gemini`, `codex-cli`. Model fallback: step-level -> run-level -> backend default.

**Claude steps load no user context by default.** Each `claude-code` call is a fresh `claude -p` with `--setting-sources ''`, `--strict-mcp-config` and `--tools ''`: no CLAUDE.md trees, no hooks, no MCP servers, no built-in tools (~5k fixed tokens instead of ~69k). A step that must call tools opts in through `config`:

```yaml
- key: search
  assistant_handle: claude-code
  config:
    tools: [Read, WebSearch]   # built-in tools to enable
    mcp_servers: [khef]        # MCP servers from ~/.claude.json; allowed as mcp__khef__*
```

`config.claude_context: tools` is the simple choice for any tool-using prompt: it keeps the lean environment but grants everything the `kdag.allowedTools` setting names (khef MCP plus Read/Write/Edit/Bash/Glob/Grep/WebFetch/WebSearch by default). `config.claude_context: user` restores the old full-environment behaviour (user settings, all MCP servers, hooks). The `kdag.claudeContext` setting changes the global default. A prompt that says "call the MCP tool" without `claude_context: tools` or `mcp_servers` will run with no tools and either fabricate or report that it has none — always declare what the prompt needs.

### 6. Set Timeouts

Guidance: code steps ~30s, short prompts ~60s, standard prompts ~120s, large context ~300-600s.

Three-level fallback (highest precedence first):
1. Run-level `step_timeout_ms` (from `run_kdag_job`)
2. Step-level `timeout_ms` (from the definition)
3. `STEP_TIMEOUT_MS = 120000` default (`apps/api/src/services/kdag-executor.ts:83`)

Resolution: `kdag-executor.ts:998` — `opts?.stepTimeoutMs || defStep.timeout_ms || STEP_TIMEOUT_MS`.

**Map-reduce timeout semantics (important):** For `map_reduce` steps, the resolved `timeoutMs` is applied **independently to every LLM subprocess call** — each batch `runPrompt` call and the synthesis `runPrompt` call. There is no aggregate cap on the whole step.

Per-phase overrides (added because synthesis often needs a different budget than batches):

| Config key | Applies to | Falls back to |
|------------|-----------|---------------|
| `batch_timeout_ms` | Every batch call in the fan-out loop | step-level `timeout_ms` |
| `synthesis_timeout_ms` | The final synthesis call | step-level `timeout_ms` |

Both only take effect when fan-out actually happens (input size exceeds `threshold`). The below-threshold single-pass branch keeps using the step-level `timeout_ms` — it is neither a batch nor a synthesis. `skip_synthesis: true` (config) collapses the synthesis call entirely; in that mode only batch budgets matter.

Example: bump synthesis to 10 min while keeping batches at 5 min:
```yaml
timeout_ms: 300000           # step default, used by batches
config:
  synthesis_timeout_ms: 600000
```

## Creating and Running a Job

### 1. Create the Job

```
create_kdag_job(
  definition_key: "my-pipeline",
  inputs: { prompt: "Content to analyze" },
  project_id: "khef"
)
```

Returns a `job_id`. The job is not running yet. Inputs are stored as an immutable snapshot.

### 2. Run the Job

```
run_kdag_job(job_id: "<id>")
```

Jobs run asynchronously via a worker pool:
- Pool has capacity -> execution starts immediately (status: `running`)
- Pool is full -> job queues automatically (status: `queued` with position)
- Pool size controlled by `kdag.maxConcurrency` setting (default 3)
- Set `queue: false` to get a 409 instead of queuing

Optional overrides: `model`, `step_timeout_ms`, `batch_delay_ms`.

### 3. Check Progress

```
get_kdag_job(job_id: "<id>")
```

Poll to check status, step results, and final output. For a specific step's full input/output:

```
get_kdag_step(job_id: "<id>", step: "analyze")
```

### 4. Export Results

```
export_kdag_job(job_id: "<id>", path: "/tmp/my-job-export")
```

Writes individual files per step with auto-detected extensions (.json, .csv, .md).

## Importing Claude Artifacts and Docs

Use [import-claude-artifact](../import-claude-artifact/SKILL.md) for this workflow. Keep the existing `import-claude-artifact` definition as the execution path; HTML preservation does not recover diagrams or widget nodes omitted by a connector export.

## Scheduling and Triggering Jobs

Beyond running a job once, the **task runner** (a background worker, default 30s tick) fires kdag jobs automatically. Two kinds, both surfaced in the Kdag UI (`/kdag/schedules`, `/kdag/triggers`) and managed via MCP tools. Agents are the primary authors; the UI is for humans to tune and oversee.

Both kinds point at a kdag job via a `kdag_job_request` — the same body shape `create_kdag_job` / `POST /api/kdag/job` accepts (e.g. `{ job_type: "session_summary", mode: "incremental" }` or `{ definition_key: "custom", prompt_text: "..." }`). The `job_definition_id` is **derived** from that request automatically — never supply it. Each firing produces a normal kdag job that shows up in the Jobs list and is traced through a fire ledger.

### Schedules (cron-driven)

A schedule fires its job on a cron expression.

```
create_schedule(
  name: "Nightly summary sweep",
  cron_expression: "0 3 * * *",        # standard 5-field cron
  timezone: "UTC",                      # optional, default UTC
  kdag_job_request: { definition_key: "custom", prompt_text: "..." },
  misfire_policy: "fire_once",          # skip | fire_once | catch_up (default fire_once)
)
```

- **misfire_policy** controls what happens when the runner was down across one or more occurrences: `skip` (drop stale), `fire_once` (collapse misses into one), `catch_up` (replay each, capped by `catch_up_max`, default 50).
- `run_schedule_now(schedule_id)` fires immediately without advancing the cron clock.
- `next_run_at` is recomputed automatically when the cron or timezone changes.

Tools: `list_schedules`, `get_schedule`, `create_schedule`, `update_schedule`, `delete_schedule`, `run_schedule_now`.

### Triggers (condition-driven)

A trigger fires when a built-in **condition evaluator** reports a match, debounced per match. The evaluator returns a per-match override that is **top-level merged** into the trigger's `kdag_job_request` template (e.g. `archived_snapshot_count_per_session` injects the matched `session_id`).

```
list_condition_types()                  # see available evaluators first

create_trigger(
  name: "Auto-consolidate sessions with many summaries",
  condition_type: "archived_snapshot_count_per_session",
  condition_config: { scope: "all", threshold_count: 15 },
  debounce_seconds: 1800,               # min seconds between fires per match (default 600)
  kdag_job_request: { job_type: "session_summary", mode: "consolidate" },
  enabled: false,                       # default true
)
```

- **Dry-run before enabling:** `evaluate_trigger(trigger_id)` returns the matches it WOULD fire without firing anything. Always preview a new trigger this way.
- **Debounce** uses a deterministic window (floor of now to the `debounce_seconds` boundary). Two evaluations in the same window fire at most once per match (`dedupe_key`).
- Current evaluators (call `list_condition_types` for the authoritative set):
  - `archived_snapshot_count_per_session` — sessions whose live summary snapshot count exceeds `threshold_count` and have no pending/running summary job. Per-match override carries `(session_id)` for consolidation.
  - (An auto-summarize `session_token_count` evaluator existed previously but was removed — its window/watermark re-arm model never worked reliably. Session summaries are manual-only now.)
- One trigger ships **disabled**, opt-in:
  - **"Auto-consolidate sessions with many summaries"** — `archived_snapshot_count_per_session` → `consolidate-session-summaries`.

Tools: `list_triggers`, `get_trigger`, `create_trigger`, `update_trigger`, `delete_trigger`, `evaluate_trigger`, `list_condition_types`.

### Fire ledgers and crash safety

Every fire attempt is a claim-first ledger row (`kdag.schedule_fires` / `kdag.trigger_fires`) inserted **before** the job is created, so a crash mid-fire never double-fires. Statuses: `claimed` → `queued` (success) | `failed_to_create` | `failed_to_run` | `abandoned` (swept after 3× the tick interval) | `skipped`. A failed fire never blocks the next occurrence — no automatic retry. Inspect runner health with `get_task_runner_status` and crashed claims with `list_stuck_claims`.

## Key Rules and Pitfalls

1. **Job inputs are immutable.** Rerun/retry uses the same stored inputs. Create a new job when inputs must change.

2. **`update_job_definition` replaces steps and inputs IN FULL.** Always call `get_job_definition` first to see current state. A snapshot is auto-saved before each update.

3. **Custom input types must exist before referencing them.** Use `list_kdag_input_types` to check, `create_kdag_input_type` to register.

4. **Prompt steps need both a prompt AND input.** The `input_source` controls the data; the instruction comes from `prompt_handle` or the `prompt` job input. A `template` input source does NOT replace the prompt.

5. **Match parsing to the input format.** LLM output from prior steps may wrap JSON in code fences — strip them before parsing JSON. Preserve raw HTML inputs verbatim instead of trimming, unwrapping, or JSON-parsing them.

6. **Use dedicated MCP tools for job results.** Use `get_kdag_job` and `get_kdag_step`, not `query_kdag` SQL.

7. **Path-like inputs get auto-normalized.** Input type keys containing `path` or `dir` trigger tilde expansion and path resolution.

8. **Seed file format is YAML frontmatter only.** The markdown body is ignored for definitions.

9. **Prompt steps inherit cwd from the job's project.** The executor resolves `cwd` from `project.path` in the database and passes it to all steps. For cross-project pipelines (e.g., a homework job created from the khef project), prompt steps see `cwd = /path/to/khef` which can mislead the LLM into thinking it can't access files elsewhere. Workaround: add explicit instructions to the prompt template telling the LLM to work from the provided input text only and ignore its working directory.

10. **Tilde in project paths causes spawn ENOENT.** `child_process.spawn` doesn't expand `~`. If a project path is stored as `~/projects/...`, code steps fail with a misleading `spawn ENOENT` error (reported against the command name, not the missing directory). Fixed via `expandTilde()` in the executor, but ensure project paths are stored as absolute paths to avoid surprises.

## MCP Tools Quick Reference

| Task | Tool |
|------|------|
| List definitions | `list_job_definitions` |
| Inspect definition | `get_job_definition(key)` |
| Create definition | `create_job_definition(key, name, steps, inputs)` |
| Update definition | `update_job_definition(key, ...)` |
| List input types | `list_kdag_input_types` |
| Register input type | `create_kdag_input_type(key, description?, format?)` |
| Create job | `create_kdag_job(definition_key, inputs)` — or `create_kdag_job(job_type: "session_summary", session_id: "me", mode)` for a session summary |
| Dry-run job | `create_kdag_job(..., dry_run: true)` — same body, returns the plan (chunks, transcript chars, map_reduce batch count) without creating a job |
| Run job | `run_kdag_job(job_id)` |
| Check status/output | `get_kdag_job(job_id)` |
| Get step detail | `get_kdag_step(job_id, step)` |
| Export to disk | `export_kdag_job(job_id, path)` |
| List jobs | `list_kdag_jobs` |
| List/get schedule | `list_schedules`, `get_schedule(schedule_id)` |
| Create/update/delete schedule | `create_schedule(...)`, `update_schedule(schedule_id, ...)`, `delete_schedule(schedule_id)` |
| Fire a schedule now | `run_schedule_now(schedule_id)` |
| List/get trigger | `list_triggers`, `get_trigger(trigger_id)` |
| Create/update/delete trigger | `create_trigger(...)`, `update_trigger(trigger_id, ...)`, `delete_trigger(trigger_id)` |
| Dry-run a trigger | `evaluate_trigger(trigger_id)` |
| List condition evaluators | `list_condition_types` |
| Runner health / stuck fires | `get_task_runner_status`, `list_stuck_claims` |
