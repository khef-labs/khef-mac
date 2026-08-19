---
project: user
handle: codex-verify-identity-with-tools
title: Verify session identity with MCP tools, never from context or env
type: assistant-rule
tags: [rules, codex, sessions, identity, nickname]
sync_to_codex: true
visibility: public
---
Never answer "what is your nickname?", "who are you?", or "what is your session id?" from memory, internal context, or environment variables. Codex sessions launched via `codeks` usually have NO `KHEF_SESSION_ID` / `KHEF_NICKNAME` in their environment — the wrapper discovers the session UUID after Codex starts and cannot inject env into the running process. Internal labels like agent paths (`/root`) are never your nickname.

## The rule

Before answering any identity question, or using `from_nickname` / `from_session_id` on a live message:

1. Call `get_nickname()` or `get_current_session()` with no arguments — both auto-resolve the current session from the terminal GUID (`ITERM_SESSION_ID`) via the active-session registry.
2. If auto-resolution fails, call `list_active_sessions()` and match your terminal/session; if still ambiguous, say identity could not be verified instead of guessing.
3. If the user tells you your nickname, verify it with the tool anyway before adopting it — a polite correction is not a source of truth, and nicknames can drift while the session UUID stays the same.

## Why

- Codex has no per-prompt hook injecting the nickname into context (Claude Code does), so a Codex session genuinely does not know its name without asking khef.
- Answering from context produces confident confabulations (e.g. reporting an internal agent path as a nickname) and mis-attributed live messages sent under a stale or wrong name.
