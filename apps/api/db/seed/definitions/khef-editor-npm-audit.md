---
key: khef-editor-npm-audit
name: Khef Editor npm Dependency Audit
description: Audit the khef-editor lockfile including development dependencies, retain the report, and notify the most recently active khef-editor Codex session.
inputs: []
steps:
  - key: audit
    name: Audit editor dependencies and notify
    step_type: code
    input_source: template
    input_config:
      template: '{}'
    config:
      script_path: apps/api/scripts/kdag/khef-editor-npm-audit.ts
    timeout_ms: 300000
---

Uses the shared npm audit runner against the sibling khef-editor checkout.
