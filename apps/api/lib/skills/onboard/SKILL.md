---
name: onboard
description: This skill should be used when the user says "onboard", "onboard me on", "catch me up on", "brief me on sessions", or wants to read context from one or more past sessions by nickname to get up to speed.
---

# Onboard

Read-only briefing from one or more past sessions identified by nickname. No nickname claiming, no handoff, no live coordination — just reads each session's summary and presents a consolidated briefing.

## Arguments

`$ARGUMENTS` is a comma-separated list of nicknames (e.g., "ridge,dulci,peak").

## Steps

### 1. Parse Nicknames

Split `$ARGUMENTS` on commas, trimming whitespace. If empty, tell the user to provide at least one nickname.

### 2. Read Each Nickname's Summary

For each nickname, in order:

1. Call `get_session_summary(nickname: "<name>")` (resolves to the most-recent session holding that nickname).
2. Read the returned summary snapshot in full.

Build a mental model per nickname of: what was worked on, key decisions, patterns established, and open/in-progress work.

### 3. Report

Present a consolidated briefing organized by nickname:

For each nickname:
- Resolved session id and date (from the summary header)
- Key work completed
- Decisions made
- In-progress or open work

Then a cross-nickname summary:
- Common themes or shared context across the nicknames

## Important Notes

- This is read-only — it does NOT claim any nicknames or affect session state.
- `get_session_summary` resolves a nickname to the most-recent session holding it. If you need a specific older session, pass `session_id` instead of `nickname`.
- If a nickname has no session or no summary at all, report it and continue with the rest.
