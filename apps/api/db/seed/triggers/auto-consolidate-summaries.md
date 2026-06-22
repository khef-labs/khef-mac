---
key: auto-consolidate-summaries
name: Auto-consolidate session summaries when archived count exceeds threshold
description: When a session accumulates more than threshold_count archived (non-trashed) summary snapshots, fire a consolidate job to merge them into one. Originals are soft-deleted to the Deleted tab and remain restorable. Polls every task-runner tick. Ships disabled — enable it once and forget. Use a high threshold (default 15) since consolidation is destructive of standalone snapshot detail; the user can still restore originals from the Deleted tab if the merged result loses anything they wanted.
enabled: false
condition_type: archived_snapshot_count_per_session
condition_config:
  scope: all
  threshold_count: 15
debounce_seconds: 3600
definition_key: consolidate-session-summaries
kdag_job_request:
  job_type: session_summary
  mode: consolidate
  notify_session_id: self
---

Built-in trigger seed. Body is ignored — all config lives in YAML frontmatter.

The `archived_snapshot_count_per_session` evaluator finds sessions whose live
(non-trashed) archival snapshot count exceeds `threshold_count`, and emits one
match per qualifying session with `(session_id)` as the override. The trigger's
request template is merged with that override into a complete consolidate job
request.

Debounce is 1 hour: consolidating a session is expensive (one LLM run with a
big prompt) and the result is immediately durable. Once consolidated, the
session drops below threshold and won't match again until new snapshots accrue.

Notify_session_id `self` resolves to the affected session's file UUID at fire
time, so the user gets a typed live-message nudge in that session's terminal
when consolidation completes.
