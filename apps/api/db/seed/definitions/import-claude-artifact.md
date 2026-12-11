---
key: import-claude-artifact
name: Import Claude Artifact
description: Import a Claude Artifact as a canvas/widget preserving its HTML/CSS by default. Optional auto classifies the content; markdown converts it to a reference.
is_system: true
inputs:
  - type: artifact_html
    required: true
    description: Raw HTML of the Claude Artifact to import
  - type: mode
    required: false
    description: "html (default): preserve original HTML/CSS as canvas/widget; auto: classify content; markdown: convert to a reference"
  - type: source_type
    required: false
    description: "claude-artifact (default) or claude-doc for connector HTML exports; enables Khef document styling without changing stored HTML"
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
