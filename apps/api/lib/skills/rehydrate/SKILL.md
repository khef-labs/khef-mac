---
name: rehydrate
description: This skill should be used when the user says "rehydrate", "rebuild context", "catch up on this session", "what was I working on", or needs to restore context after a /compact in the current session.
---

# Rehydrate

Rebuild context after a `/compact` event by reading this session's full persisted session summary. This runs within the same session: no nickname claim, no handoff.

## When to Use

After `/compact` strips detailed context from the conversation, or any time you need to re-establish what this session was doing.

## Arguments

`$ARGUMENTS` is optional. If provided, it is a **session UUID** to rehydrate instead of the current session. If omitted, the current session is resolved automatically.

## Steps

### 1. Fetch the Session Summary

Call `get_session_summary`. Omit `session_id` to use the current session, or pass `$ARGUMENTS` as `session_id` if provided.

The tool returns the current summary snapshot inline. This is the canonical persisted catch-up source.

If no summary exists, say so plainly and offer to check recent memories/todos instead. Do not fabricate context.

### 2. Read and Internalize

Read the summary in full. Pay attention to file paths, decisions, errors, open work, and the immediate next step.

### 3. Check for Assigned Work

Search for open or in-progress assistant-todos in the current project:

```
search_memories(type: "assistant-todo", status: "open", project_id: "<current-project>")
search_memories(type: "assistant-todo", status: "in_progress", project_id: "<current-project>")
```

Cross-reference these with what the summary describes as in-progress work.

### 4. Report

Summarize what you rebuilt:
- Source used (session summary, or no summary available)
- Current state: what was done and what works now
- Open threads: the immediate next step, blockers, deferred decisions
- Open todos or unfinished tasks
- Confirm readiness to continue

## Important Notes

- This does NOT claim or change your nickname.
- The old distilled rehydrate-summary system has been retired. Use the full session summary instead.
