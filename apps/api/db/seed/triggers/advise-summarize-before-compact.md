---
key: advise-summarize-before-compact
name: Advise summarize before /compact
description: >-
  Advisory (notification-only) trigger. When an active claude-code session's
  context window crosses a token level with no fresh summary this cycle, raise an
  in-app bell/toast suggesting the user summarize before /compact. Never creates a
  job — the user runs the summary manually. Re-arms once per cycle (a new summary
  or a /compact starts a fresh cycle). Ships disabled; opt in on the Triggers page.
enabled: false
action_type: notification
condition_type: session_context_threshold
condition_config:
  scope: all-active
  threshold_tokens: 650000
  assistant_handle: claude-code
  regrowth_step_fraction: 0.25
debounce_seconds: 600
notify_on_completion: true
---

# Advise summarize before /compact

Encodes the manual summary loop as an advisory: one nudge per window-fill cycle,
fired while the context window is full (pre-compact). `/compact` resets the
cycle by landing a new `session_compactions` row, which changes the trigger's
cycle-identity dedupe key and re-arms a single fresh advisory.

This is **notify-only** (`action_type: notification`): it raises an in-app bell
notification and never creates a `session_summary` job. The user clicks/runs the
summary themselves — the advisory just reminds them before they lose the live
context to `/compact`.

Disabled by default. Enable on the Triggers page (`/triggers`) once you want the
nudge. The `threshold_tokens` (default 650k) is the level gate; tune it there.

`regrowth_step_fraction` (default 0.25) controls the re-reminder: after the
threshold alert, if you keep working without compacting, it nudges again every
time context grows another 25% of the threshold (e.g. at 650k threshold:
+162.5k, +325k, ...). Set it to `0` to get only the single alert at the
threshold. Changing `threshold_tokens` also re-arms a fresh alert (the alert is
keyed on session + summary + compaction + threshold + growth-step).
