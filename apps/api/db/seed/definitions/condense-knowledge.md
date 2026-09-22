---
key: condense-knowledge
name: Condense Knowledge Memories
description: Review a project's knowledge memories, write a short brief for each one that is too long to carry in every session's context, then hide the full version from Claude's auto-import and resync the project's knowledge to disk. Seed-backed memories are excluded — their seed file is the source of truth.
is_system: false
inputs:
  - type: project_handle
    required: false
    description: Project whose knowledge memories should be reviewed. Optional when condense_handles holds memory UUIDs — the project is inferred from them. Required for a threshold run or when selecting by bare handle, since handles are not unique across projects.
    example: khef
  - type: condense_threshold
    required: false
    description: Minimum content length in characters to be a candidate (default 8000)
    example: "8000"
  - type: condense_handles
    required: false
    description: Explicit memories to condense, bypassing the threshold. Accepts handles or memory UUIDs, mixed, separated by newlines or commas.
    example: |
      ctx-browser-pty-terminal
      019b0000-0000-7000-8000-000000000001
steps:
  - key: gather
    name: Gather Candidates
    step_type: code
    input_source: template
    input_config:
      template: '{"project_handle": "{{job_input.project_handle}}", "threshold": "{{job_input.condense_threshold}}", "handles": "{{job_input.condense_handles}}"}'
    config:
      script_path: scripts/kdag/gather-knowledge-candidates.ts
    timeout_ms: 60000
  - key: write_briefs
    name: Write Briefs
    step_type: map_reduce
    assistant_handle: claude-code
    prompt_handle: condense-knowledge-memory
    input_source: previous_step
    input_config:
      step_key: gather
    config:
      split_mode: line
      batch_size: 1
      threshold: 0
      batch_prompt_handle: condense-knowledge-memory
      skip_synthesis: true
      merge_template: "{{output}}"
      batch_delay_ms: 1000
    timeout_ms: 300000
  - key: apply
    name: Write Briefs and Hide Originals
    step_type: code
    input_source: template
    input_config:
      template: "{{step.gather}}\n{{step.write_briefs}}"
    config:
      script_path: scripts/kdag/apply-knowledge-briefs.ts
    timeout_ms: 120000
---

# Condense Knowledge Memories

Finds knowledge memories (`context`, `pattern`, `commands`) long enough to be a
context-budget problem, writes a short **brief** for each, then hides the full
version so the brief takes its place in CLAUDE.md.

The brief is a pointer, not a replacement for the knowledge. It names the
subsystem, lists the identifiers worth remembering, and says which situations
call for reading the full memory. The full memory keeps all of its content and
stays searchable through MCP and the UI.

## Why seed-backed memories are excluded

A memory carrying `seed-path` metadata lives as a file under
`apps/api/db/seed/memories/`. That file is the source of truth, so a database
write here would be reverted by the next `db:seed:sync`. Those memories are
seeded deliberately; condense them by editing the seed file instead.

## Order of operations

Per memory: write the brief, relate it to the full version, verify it reads
back, and only then set `sync_to_claude: false` on the full memory. The
verification gates the hide, so a memory is never dropped from context without
its replacement already in place. After every memory is processed the project's
knowledge is resynced to disk once.

## Reversing a run

Delete the brief and set `sync_to_claude` back to `true` on the full memory,
then resync. No content is destroyed by a run.
