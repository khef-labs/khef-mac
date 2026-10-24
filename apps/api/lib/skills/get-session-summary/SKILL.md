---
name: get-session-summary
description: Use when the user asks for the "session summary", "get session summary", "fetch the summary", invokes /get-session-summary or $get-session-summary, or wants an archived session summary snapshot loaded into context. Always call get_session_summary; never answer from context or a compaction continuation.
---

# Get Session Summary

Fetch the archived summary snapshot for a session by calling the `get_session_summary` MCP tool, read it, and confirm in a few lines that you did. This is a tool call, not a recall task, and the reply is an acknowledgement, not a relay.

The point of the call is to load the snapshot into your context so you can continue the session with it. The user already has the full text on the Summaries page. Printing it back is noise.

## Read this first: the compaction trap

This skill is often run just after context compaction. At that moment your context may hold a continuation note written during compaction. It is NOT what this skill returns.

| | Compaction summary | Session summary snapshot |
|---|---|---|
| Written by | The assistant during compaction | The `session_summary` kdag job |
| Lives in | Your context window | `session_summary_snapshots` in Postgres |
| Shown at | Nowhere in the UI | `/sessions/:id/summaries`, top row, `current` badge |

Answering from the compaction summary is the exact failure this skill exists to prevent. Do not recap the current state. Do not describe what you were working on. Do not summarize what you remember. Call the tool.

## Steps

1. Call `get_session_summary` before writing any prose.
   - No session identifier in the current request: `get_session_summary()` (auto-resolves the current session).
   - A nickname in the current request (e.g. `lotti`): `get_session_summary(nickname: "lotti")`.
2. Read the whole snapshot. It is now your source of truth for what happened earlier in the session; prefer it over the compaction summary when they disagree.
   - If the tool result is too large and gives you a saved file path, read that file in successive chunks through its final line before replying. Reading its opening and handoff sections, or grepping its headings, does not count as reading the snapshot.
   - If the full snapshot is unavailable, say that it was not fully loaded instead of claiming you read it.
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
