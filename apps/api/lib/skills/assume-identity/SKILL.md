---
name: assume-identity
description: This skill should be used when the user says "assume identity", "assume the <name> identity", "become <name>", "this session is the new <name>", "take over the <name> identity", or wants the current session to become the holder of a named session identity.
---

# Assume Identity

Make the current session the holder of a durable named session identity (e.g. `hana`), inheriting its summaries, compactions, searchable history, and live-message routing — then catch up on the inherited context.

## Workflow

1. **Determine the target name.** Take it from the user's phrasing or the skill arguments (`/assume-identity hana` → `hana`). If no name was given, ask — never guess. Names are case-insensitive, kebab-friendly (`a-z0-9_-`), and `me`/`all` are reserved.

2. **Assume the identity.** Call the MCP tool:

   ```
   assume_session_identity(name: "<name>")
   ```

   Omit `session_id` — the tool resolves the current session automatically from the heartbeat registration. Do NOT pass `confirm_active_previous` on the first attempt.

3. **Handle an active previous holder.** If the call fails with an `active_previous_holder` conflict, the name is currently held by a session that is still active. Report who holds it and STOP — do not retry with `confirm_active_previous: true` until the user explicitly confirms the takeover. (Usually the right move is for the user to exit the old session first.)

4. **Report the result.** On success, state:
   - the identity name now held by this session (the session's nickname is updated to match; the `UserPromptSubmit` hook will confirm it as authoritative on the next prompt),
   - the previous holder (now relabeled `<name>~N`), if any,
   - member session count and inherited artifact counts (summaries / compactions).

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

6. **Catch up on the inherited context.** The assume result already includes the identity's latest inherited summary (`include_inherited_summary` defaults to true) — read it from the tool result directly; do NOT call `get_session_summary` again for the same document. Give the user a compact recap: overview, open work / next steps, and any in-flight items. Only fall back to `get_session_summary(nickname: "<name>")` if the result carried no summary but the artifact counts say one exists. If the identity has no summary yet, say so and skip the recap.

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
