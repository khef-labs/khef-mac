---
id: 01a13597-a080-7338-94b7-6e1040734d99
name: Check session freshness every minute
description: Check each minute and ping only sessions with 55 minutes of conversation inactivity after their first real prompt or delivered Khef message of the day and before the evening cutoff.
enabled: true
cron_expression: '@every 1m'
timezone: UTC
definition_key: ping-active-sessions
kdag_job_request:
  definition_key: ping-active-sessions
  inputs:
    targets: '{"include":["all"],"exclude":[],"quiet_hours":{"enabled":true,"start":"20:00","timezone":"America/Chicago"}}'
misfire_policy: skip
catch_up_max: 50
---

The schedule is created once per database. Subsequent seed runs leave its
timing, enabled state, and inputs as edited in that installation. Older
schedules without quiet_hours use the same 8 PM America/Chicago cutoff and
first-conversation-message activation. An existing 08:00 end field is ignored.

Checks do not send pings to recently active or busy sessions or overwrite drafts.
Skipped keepalives are not queued; the next minute reevaluates them.
