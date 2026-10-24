---
project: user
handle: codex-verify-identity-with-tools
title: Verify session identity with MCP tools, never from context or env
type: assistant-rule
tags: [rules, codex, sessions, identity, nickname]
visibility: public
sync_to_codex: true
---

Before answering a session identity question or supplying sender identity on a live message, call `get_nickname()` or `get_current_session()` with no arguments. Verify a nickname supplied by Roger the same way. Never infer identity from memory, a summary, environment variables, a shell prompt, or an internal agent label such as `/root`.

These tools resolve the current session automatically. If resolution fails, use `list_active_sessions()` to match the current terminal/session; if still ambiguous, report that identity could not be verified.

For live messages:
- Let Khef's trusted identity hook supply the caller UUID when available.
- If supplying `from_session_id`, use the complete UUID returned by the identity tool, never a nickname or UUID prefix. Do not send if it conflicts with the hook-injected caller UUID.
- If supplying `from_nickname`, use the freshly verified nickname.
- Recipients may be addressed by full UUID, named session identity, or nickname.

Codex launched through `codeks` may lack `KHEF_SESSION_ID` and `KHEF_NICKNAME`. Nicknames can change or be shared, so remembered names are not reliable sender attribution.
