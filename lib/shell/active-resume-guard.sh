#!/usr/bin/env bash
# Shared confirmation before opening a transcript that has a live process.

khef_confirm_active_resume() {
  local api="$1" assistant="$2" wanted="$3" active match answer
  # This endpoint checks PID liveness before returning cached active rows.
  # An API outage should not prevent a normal resume.
  active=$(curl -sf "$api/api/active-sessions?assistant=$assistant&status=active" 2>/dev/null) || return 0
  match=$(printf '%s' "$active" | python3 -c '
import json, sys
try:
    data = json.load(sys.stdin)
    assistant, wanted = sys.argv[1], sys.argv[2].lower()
    matches = [s for s in data.get("sessions", [])
               if s.get("status") == "active"
               and s.get("assistant", {}).get("handle") == assistant
               and str(s.get("id", "")).lower().startswith(wanted)]
    if len(matches) == 1:
        s = matches[0]
        print("|".join([s["id"], s.get("nickname") or "", str(s.get("pid") or "")]))
except (ValueError, TypeError, KeyError):
    pass
' "$assistant" "$wanted")
  [ -n "$match" ] || return 0

  local sid nickname pid label
  IFS='|' read -r sid nickname pid <<< "$match"
  label='session'
  [ "$assistant" = 'codex-cli' ] && label='Codex session'
  [ "$assistant" = 'claude-code' ] && label='Claude session'
  printf 'Warning: %s %s%s is already active%s.\n' \
    "$label" "$sid" "${nickname:+ ($nickname)}" "${pid:+ (PID $pid)}" >&2
  printf 'Resume it in another process anyway? [y/N] ' >&2
  if ! { read -r answer < /dev/tty; } 2>/dev/null; then
    echo 'Resume cancelled.' >&2
    return 1
  fi
  case "$answer" in
    y|Y|yes|YES) return 0 ;;
    *) echo 'Resume cancelled.' >&2; return 1 ;;
  esac
}
