---
key: capture-browser-tabs
name: Capture Chrome tabs
description: Record regular Chrome windows on this Mac for Tabs history.
inputs: []
steps:
  - key: capture
    name: Record Chrome tabs
    step_type: code
    input_source: template
    input_config:
      template: '{}'
    config:
      script_path: apps/api/scripts/kdag/capture-browser-tabs.ts
    timeout_ms: 60000
---
