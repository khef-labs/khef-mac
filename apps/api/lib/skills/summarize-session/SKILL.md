---
name: summarize-session
description: This skill should be used when the user says "summarize this session", "summarize session", "/summarize-session", "run a session summary", "update my summary", "kick off a summary job", "regenerate the summary", or wants a session_summary kdag job started for the current session (or another session by nickname). It always dry-runs first to show the chunk and batch count, starts the job only when the size is normal or the user confirms, and returns. It does not wait for the job or print the summary; use /get-session-summary for that once the completion live message arrives.
---

# Summarize Session

Start a `session_summary` kdag job for a session. The job reads the session's synced chunks, runs the `session-summary` (or `consolidate-session-summaries`) definition, and writes a new snapshot to `session_summary_snapshots`. This is the same job the Summarize, Update, and Regenerate buttons start on the session Summaries page.

**Always dry-run first.** A `full` run on a long session fans out to 100 or more map_reduce batches where an `incremental` run is usually 5 or 6. That has been triggered by accident before. The dry run shows the size before anything is created, and the gate below decides whether to proceed or ask.

## Arguments

`$ARGUMENTS` is optional. Words may appear in any order.

- **A mode word**: `full`, `incremental`, or `consolidate`.
  - `full` summarizes the whole transcript from scratch. On a session that already has a summary this is a regenerate.
  - `incremental` updates the existing summary using only chunks added since it was generated.
  - `consolidate` merges the session's archived snapshots and compactions into one snapshot (needs at least two sources).
  - Omitted: `incremental` when the session already has a summary, otherwise `full`.
- **`yes`** skips the confirmation gate (the dry run still runs and is still shown).
- **Any other word** is a session nickname (e.g. `lotti`). Omitted: the calling session.

## Steps

1. **Sync first.** Call `trigger_session_sync()` and wait for it to return. The job reads `session_chunks`, not the JSONL file. Skipping this makes `incremental` fail with "No new session content" and makes `full` miss the most recent turns.

2. **Resolve the target and current state** with one call:
   - No nickname: `get_session_summary()`.
   - Nickname: `get_session_summary(nickname: "<name>")`.

   Read the `Session ID:` line from the header. It is present even when there is no summary yet. Note whether the body says "No summary available for this session" and whether a `Job status:` line shows `pending` or `running`.

3. **Pick the mode.** Use the argument if given. Otherwise `incremental` when a summary exists, `full` when it does not. If the user asked for `incremental` but no summary exists, say so and use `full`.

4. **Stop if a job is already running.** If step 2 showed a pending or running job, report that and stop. Do not start a second one; the API returns 409 anyway.

5. **Dry run.** Same call as the real create, with `dry_run: true`:

   ```
   create_kdag_job(
     job_type: "session_summary",
     session_id: "me",              # or the Session ID from step 2 for a nickname
     mode: "<mode>",
     dry_run: true,
   )
   ```

   Show the user the plan lines that matter: mode, session chunks included, transcript size, `Batches:`, and `LLM calls:`. Nothing has been created yet.

6. **Gate.** Proceed to step 7 without asking when ALL of these hold:
   - the dry run's `Batches:` line is 8 or fewer, and
   - the mode is not a regenerate (a regenerate is `full` with `Existing summary: yes`).

   Otherwise stop and ask in one line, quoting the numbers, e.g. "This is a full regenerate: 32 chunks, 1.9M chars, 41 batches, 42 LLM calls. Start it?" Wait for a yes. `yes` in `$ARGUMENTS` counts as that answer.

7. **Create and run the job:**

   ```
   create_kdag_job(
     job_type: "session_summary",
     session_id: "me",              # same value as the dry run
     mode: "<mode>",
     notify_session_id: "me",
   )
   run_kdag_job(job_id: "<job id from create>")
   ```

   `notify_session_id: "me"` delivers a live message to this session when the job finishes, so the user does not have to poll.

8. **Report and return.** State the mode, the batch count from the dry run, the job id, and the link `http://localhost:5174/kdag/jobs/<job id>`. Say that a live message will arrive when the summary lands. Do not wait, poll, or read the summary. If the user wants it afterward, that is `/get-session-summary`.

## Error handling

The dry run and the real create return the same errors, so most of these surface at step 5.

| API error | What it means | What to do |
|---|---|---|
| 400 "No new session content since the last summary" | `session_chunks` has nothing newer than the current snapshot | Say the summary is already current. Offer `full` only if the user wants a rewrite. |
| 400 "No existing summary to update" | `incremental` on a session with no summary | Rerun with `full`. |
| 400 about consolidate sources | Fewer than two snapshots and compactions | Say consolidate needs at least two sources and stop. |
| 409 | A summary job is already pending or running for this session | Report the existing job and stop. |

## What this skill does not do

- It does not print the summary. That is `/get-session-summary`.
- It does not wait for completion. The completion live message says "Your session summary just landed" and includes the duration.
- It does not run on subagent transcripts; only pass a real session.
- It does not skip the dry run, even with `yes`. `yes` only answers the gate.
