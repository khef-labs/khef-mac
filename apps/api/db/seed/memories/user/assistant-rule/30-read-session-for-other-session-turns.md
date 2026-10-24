---
project: user
handle: read-session-for-other-session-turns
title: Use read_session to inspect another session's latest turns
type: assistant-rule
tags: [rules, sessions, transcripts, mcp, claude-code, codex]
sync_to_codex: true
visibility: public
---
When asked to read another Claude Code or Codex session's latest turn, use:

`read_session(session_id: "<session-id>", tail: 5)`

Use `read_session` first even when the target session is active or belongs to a different assistant. Increase `tail` if the returned entries do not include the relevant conversational turn.

Do not use `check_live_messages`, `count_live_messages`, or other live-message tools for this purpose. Those tools read the current session's inbox; they do not read another session's transcript. Use them only when asked to check incoming messages, such as when the user says "ding."
