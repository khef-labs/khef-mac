---
name: get-session-summary
description: This skill should be used when the user asks for the "session summary", "get session summary", "show the summary", "/get-session-summary", or wants the full summary snapshot of the current session (or another session by nickname). This is the detailed snapshot shown under the "Summaries" tab on the session Summaries page.
---

# Get Session Summary

Return the full summary snapshot for a session — the same content shown under the **Summaries** tab at `/sessions/:id/summaries` (top row, `current` badge).

## Arguments

`$ARGUMENTS` is optional.

- **Empty** — return the calling session's latest summary.
- **A nickname** (e.g., `lotti`, `briny`) — return the latest summary for the most-recent session that holds that nickname.

## Steps

Call `get_session_summary` once:

- No `$ARGUMENTS` → `get_session_summary()` (auto-resolves the current session).
- Nickname in `$ARGUMENTS` → `get_session_summary(nickname: "<name>")`.

The tool returns the snapshot header (id, assistant, generated/updated dates, snapshot count) followed by the full snapshot content.

If the tool returns "No summary available for this session", tell the user that and stop — do not invent a substitute. They can generate one from the session Summaries page or via the `session_summary` kdag job.

## When NOT to use this skill

- To inspect non-current snapshots (older entries on the Summaries tab), use the session Summaries page directly — this skill always returns the top/current snapshot.
