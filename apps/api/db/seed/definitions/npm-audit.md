---
key: npm-audit
name: Npm Dependency Audit
description: Audit all four Khef npm lockfiles including development dependencies. Preserve advisory reports and notify the most recently active Khef Codex session at completion. No dependency changes or LLM calls.
inputs: []
steps:
  - key: audit
    name: Audit npm dependencies and notify
    step_type: code
    input_source: template
    input_config:
      template: '{}'
    config:
      script_path: apps/api/scripts/kdag/npm-audit.ts
    timeout_ms: 300000
---

Run `npm audit --json --package-lock-only` in the root workspace, API, UI, and MCP server.
Includes development, optional, and peer dependencies. Records each complete report in the Kdag output.
Findings are reported as `vulnerable`; registry failures, missing locks, malformed reports, and notification errors fail the run.
The live-message recipient is selected after the audits from active `codex-cli` sessions in project `khef`, ranked by recent conversation activity, with presence time as fallback.
If no matching session is active, the output records the skipped notification; the report and requested desktop notification remain available.
The schedule is machine-local and requires the Khef API to be running. Missed runs should use `fire_once`, not a backlog of repeated audits.
