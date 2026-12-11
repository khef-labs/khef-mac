---
key: ping-active-sessions
name: Ping Active Sessions
description: Ping selected idle sessions after 55 minutes without conversation activity and before the evening cutoff
is_system: false
inputs:
  - type: targets
    required: false
    description: 'JSON config with include/exclude selectors and optional quiet_hours: {"enabled":true,"start":"20:00","timezone":"America/Chicago"}. Checks run every minute; pings require 55 minutes since the last conversation activity or successful keepalive, an idle assistant, and clear input. Skipped pings are not queued. Each session activates after its first real prompt or delivered Khef UI, Voice, or inter-session message that day; scheduled pings do not activate it. Start is the evening cutoff. An old end field is accepted but ignored. Selectors are all, session:<id>, name:<nickname>, project:<handle>, or assistant:<handle>.'
steps:
  - key: ping
    name: Send ping to active sessions
    step_type: code
    input_source: template
    input_config:
      template: '{{job_input.targets}}'
    config:
      script_path: apps/api/scripts/kdag/ping-active-sessions.ts
    timeout_ms: 300000
---
