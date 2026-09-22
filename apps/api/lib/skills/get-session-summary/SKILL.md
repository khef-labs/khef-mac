---
name: get-session-summary
description: This skill should be used when the user asks for the "session summary", "get session summary", "fetch the summary", "/get-session-summary", or wants the archived summary snapshot of the current session (or another session by nickname) loaded into context. It always requires a get_session_summary tool call. Never answer from context, and never from a /compact continuation summary. Reply with a short acknowledgement, not the summary text.
---

# Get Session Summary

Fetch the archived summary snapshot for a session by calling the `get_session_summary` MCP tool, read it, and confirm in a few lines that you did. This is a tool call, not a recall task, and the reply is an acknowledgement, not a relay.

The point of the call is to load the snapshot into your context so you can continue the session with it. The user already has the full text on the Summaries page. Printing it back is noise.

## Read this first: the compaction trap

This command is usually run right after `/compact`. At that moment your context holds a compaction summary, a continuation note Claude Code wrote so you could keep working. It is NOT what this skill returns.

| | Compaction summary | Session summary snapshot |
|---|---|---|
| Written by | Claude Code during /compact | The `session_summary` kdag job |
| Lives in | Your context window | `session_summary_snapshots` in Postgres |
| Shown at | Nowhere in the UI | `/sessions/:id/summaries`, top row, `current` badge |

Answering from the compaction summary is the exact failure this skill exists to prevent. Do not recap the current state. Do not describe what you were working on. Do not summarize what you remember. Call the tool.

## Steps

1. Call `get_session_summary` before writing any prose.
   - No `$ARGUMENTS`: `get_session_summary()` (auto-resolves the current session).
   - Nickname in `$ARGUMENTS` (e.g. `lotti`): `get_session_summary(nickname: "lotti")`.
2. Read the whole result. It is now your source of truth for what happened earlier in the session; prefer it over the compaction summary when they disagree.
3. Reply with a short acknowledgement, at most five lines, copied from the tool result:
   - the snapshot id, generated date, and snapshot count from the header
   - one line naming the last item under "Current State / Handoff" or "Next Steps", so the user can see you read the right snapshot

   Do not print the snapshot content. Do not recap it, summarize it, or list its sections. If the user wants detail, they will ask.
4. If the tool returns "No summary available for this session", say exactly that and stop. Do not substitute a summary of your own. The user can generate one from the session Summaries page or the `/summarize-session` skill.

## Self-check before sending

If your reply does not contain a snapshot id and a generated-at timestamp copied from a tool result in this turn, you have not done the task. Go back to step 1.

If your reply is longer than a few lines, you have done too much. Cut it down to the acknowledgement.

## When NOT to use this skill

- To inspect older snapshots on the Summaries tab, use the page directly. This skill only loads the current snapshot.
- To show the user the summary text, point them at `http://localhost:5174/sessions/<session id>/summaries` instead of pasting it.
