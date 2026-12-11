---
name: assume-identity
description: Use when asked to assume or take over a named Khef session identity, become a named session, or make the current session the new holder of an identity.
---

# Assume Identity

Make the current session the holder of a durable named session identity (e.g. `hana`), inheriting its summaries, compactions, searchable history, and live-message routing — then catch up on the inherited context.

In user-facing language, say this session will **become the named identity** (for example, “This session will become carol”). Do not suggest that the named identity takes over the physical session.

## Workflow

1. **Determine the target name.** Take it from the user's phrasing or the skill arguments (`/assume-identity hana` → `hana`). If no name was given, ask — never guess. Names are case-insensitive, kebab-friendly (`a-z0-9_-`), and `me`/`all` are reserved.

2. **Assume the identity.** Call the MCP tool:

   ```
   assume_session_identity(name: "<name>")
   ```

   Omit `session_id` — the tool resolves the current session automatically from the heartbeat registration. Do NOT pass `confirm_active_previous` on the first attempt.

3. **Handle an active previous holder.** If the call fails with an `active_previous_holder` conflict, the name is currently held by a session that is still active. Report who holds it and STOP — do not retry with `confirm_active_previous: true` until the user explicitly confirms the takeover. (Usually the right move is for the user to exit the old session first.)

4. **Record the result.** Note the identity name, previous holder (now relabeled `<name>~N`) if any, member session count, and inherited artifact counts. The session's nickname is updated to match; the `UserPromptSubmit` hook will confirm it on the next prompt.

5. **Repaint the iTerm badge immediately.** The badge is normally repainted by the `UserPromptSubmit` hook, so without this step it shows the old nickname until the user's next prompt. Run this via Bash (substitute `<name>` and the current session file UUID from the assume result):

   ```bash
   NICK="<name>"; SHORT="<first-8-chars-of-session-file-uuid>"; BADGE="$NICK ($SHORT)"
   ITERM_SID="${ITERM_SESSION_ID##*:}"
   if [ -n "$ITERM_SID" ]; then osascript \
     -e 'tell application "iTerm2"' -e 'repeat with w in windows' \
     -e 'repeat with t in tabs of w' -e 'repeat with s in sessions of t' \
     -e "if id of s is \"$ITERM_SID\" then" \
     -e "tell s to set variable named \"user.khef_nickname\" to \"$NICK\"" \
     -e "tell s to set variable named \"user.khef_badge\" to \"$BADGE\"" \
     -e "tell s to set variable named \"user.claude_nickname\" to \"$NICK\"" \
     -e "tell s to set variable named \"user.claude_badge\" to \"$BADGE\"" \
     -e 'return "ok"' -e 'end if' -e 'end repeat' -e 'end repeat' -e 'end repeat' \
     -e 'end tell' -e 'return "not_found"' >/dev/null 2>&1 || true; fi
   ```

   Best-effort: if `ITERM_SESSION_ID` is unset (not an iTerm pane), skip silently — the hook self-heals the badge on the next prompt either way.

6. **Build the handoff from archived artifacts.**
   - Read the latest inherited summary from the assume result directly; count it as one of the two snapshots and do not fetch it again. If it is missing but summaries exist, call `get_session_summary(nickname: "<name>")` as a starting point.
   - Use `query_khef` to list snapshot and compaction metadata for this named identity. Include rows linked by `identity_id` and legacy rows with a null `identity_id` whose `session_id` belongs to `session_identity_members`. Exclude trashed snapshots. Fetch full content for the two most recent distinct summary snapshots, ordered by creation time across all member sessions. Do not read every older snapshot; fetch an additional one only to resolve a concrete gap in the handoff.
   - For Codex member sessions, also query `session_compaction_summaries` by every `session_identity_members.session_id`, regardless of archive counts. Match readable summaries to `session_compactions` on both `session_id` and `event_at`; an encrypted compaction placeholder does not mean its readable summary is missing. Read relevant summaries newer than or not covered by the snapshots. If a newer compaction lacks a readable summary, check the previous holder's recent transcript for later work and disclose the gap.
   - Read compactions that are newer than, or not clearly covered by, those two summaries. If fewer than two summaries exist, also read up to the two most recent compactions. If no archived artifacts exist, say that the identity has no documented handoff. Do not substitute a raw transcript search unless Roger asks or a specific gap needs checking.

7. **Report the handoff.** State the identity, previous holder if any, member and artifact counts. Synthesize the reviewed summaries and compactions into a compact account of the ongoing goal, key decisions, completed work, open work, blockers, and next concrete action. Distinguish current work from superseded or completed items, and identify gaps in what the selected artifacts cover.

## What assuming an identity means

- **Physical sessions are carriers; the name is durable.** This session's transcript file and DB row stay its own. The identity (`session_identities`) just points at this session as the current holder, and this session joins the identity's member list.
- **Nothing is deleted or moved.** The previous holder's transcript, chunks, and artifacts stay intact under its own session row, relabeled `<name>~N` for reference.
- **Search spans the identity.** "Search your session" style queries by name resolve through the identity: fulltext, grep, and kvec searches cover all member sessions; summaries and compactions are owned by the identity with source-session provenance.
- **New summaries build on inherited ones.** The first incremental summary after assuming folds the inherited summary and consumes this session's chunks from index 0 — no full regenerate needed.
- **Live messages addressed to the name** are delivered to this session (the current holder) while it is active.

## Tips

- The operation is reversible: the previous session (or any member) can re-assume the name later with the same tool.
- Repeated assume by the current holder is an idempotent no-op — safe to run again if unsure it took.
- To check who holds a name without assuming it: `GET /api/session-identities/<name>` or ask for the identity on the session Summaries page.
- After a `/compact` in a holder session, use `/get-session-summary` for catch-up — assuming is only for taking the name over, not for rebuilding context mid-session.
- Typical succession flow for a heavy session: exit the old session, start a fresh one, `/assume-identity <name>`, continue working.
