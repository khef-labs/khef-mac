---
id: 919b0940-daa6-46dc-abf4-4019b66d6110
name: Capture Chrome tabs hourly
description: Record open Chrome tabs in browser history tables.
enabled: true
cron_expression: '0 * * * *'
timezone: UTC
definition_key: capture-browser-tabs
kdag_job_request:
  definition_key: capture-browser-tabs
  inputs: {}
misfire_policy: skip
---
