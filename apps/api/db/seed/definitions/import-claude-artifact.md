---
key: import-claude-artifact
name: Import Claude Artifact
description: Classify a Claude Artifact's HTML and import it as a khef memory — canvas/widget for interactive content, markdown reference for documents.
is_system: true
inputs:
  - type: artifact_html
    required: true
    description: Raw HTML of the Claude Artifact to import
steps:
  - key: import
    name: Classify and Import
    step_type: code
    input_source: job_input
    input_config:
      input_type: artifact_html
    config:
      script_path: apps/api/scripts/kdag/import-artifact.ts
    timeout_ms: 60000
---
