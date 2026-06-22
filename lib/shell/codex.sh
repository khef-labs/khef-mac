#!/bin/bash
#
# codex.sh — Codex CLI session helpers (resume).
#
# Sourced automatically by `khef.sh`. Provides:
#   - `codexresume` / `cdr`  — list or resume Codex sessions for the current
#                              project, using khef's session DB for nicknames.
#
# The `codeks` launch wrapper lives at `codeks.sh` and is invoked as a binary,
# not sourced.

: "${KHEF_DIR:=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
: "${KHEF_API:=${KHEF_API_URL:-http://localhost:3201}}"

# Resume a recent Codex session for the current project.
# Usage: codexresume [nickname-or-prefix]
#   codexresume        # list top 5 codex sessions, pick interactively
#   codexresume xenia  # resume latest codex session with nickname "xenia"
#   codexresume a1b2   # resume first session matching ID prefix
codexresume() {
    trap 'echo ""; return 0' INT
    local prefix="${1:-}"
    local project=$(basename "$(pwd)")
    local api="$KHEF_API/api"
    local codex_sessions_root="$HOME/.codex/sessions"
    local codeks_bin="$KHEF_DIR/lib/shell/codeks.sh"

    # Named/prefix mode: try khef nickname lookup first, then short ID prefixes,
    # then delegate to codeks which keeps the resumed session registered.
    if [ -n "$prefix" ]; then
        # Nickname lookup via the indexed /api/sessions list (DESC by recency).
        # Prefer the most recent codex-cli session in this project; fall back to
        # most recent across projects.
        local nick_match=""
        nick_match=$(curl -sf "$api/sessions?nickname=$prefix&assistant=codex-cli&limit=50" 2>/dev/null \
            | jq -r --arg project "$project" '
                (.sessions // []) as $all
                | ($all | map(select(.project.handle == $project))) as $scoped
                | (if ($scoped | length) > 0 then $scoped else $all end)
                | (first // {})
                | .session_id // empty' 2>/dev/null)

        if [ -n "$nick_match" ]; then
            echo "Resuming: $prefix ($nick_match)"
            "$codeks_bin" resume "$nick_match"
            return
        fi

        if [[ "$prefix" =~ ^[0-9a-fA-F-]{4,}$ ]]; then
            local prefix_match=""
            prefix_match=$(curl -sf "$api/sessions?project=$project&assistant=codex-cli&session_id=$prefix&limit=1&sort=updated_at&order=desc" 2>/dev/null \
                | jq -r '.sessions[0].session_id // empty' 2>/dev/null)

            if [ -z "$prefix_match" ] && [ -d "$codex_sessions_root" ]; then
                prefix_match=$(python3 - "$(pwd)" "$codex_sessions_root" "$prefix" <<'PY' 2>/dev/null
import json
import sys
from pathlib import Path

cwd = sys.argv[1]
root = Path(sys.argv[2])
prefix = sys.argv[3].lower()
matches = []

for path in root.rglob("*.jsonl"):
    try:
        stat = path.stat()
        with path.open("r", encoding="utf-8") as fh:
            first = fh.readline()
        payload = json.loads(first).get("payload", {})
        session_id = str(payload.get("id") or "")
        if payload.get("cwd") == cwd and session_id.lower().startswith(prefix):
            matches.append((stat.st_mtime, session_id))
    except Exception:
        continue

if matches:
    print(sorted(matches, reverse=True)[0][1])
PY
)
            fi

            if [ -n "$prefix_match" ]; then
                echo "Resuming: $prefix_match"
                "$codeks_bin" resume "$prefix_match"
                return
            fi
        fi

        "$codeks_bin" resume "$prefix"
        return
    fi

    # List mode: use khef's session DB first so nicknames are available.
    local api_sessions=""
    api_sessions=$(curl -sf "$api/sessions?project=$project&assistant=codex-cli&limit=5&sort=updated_at&order=desc" 2>/dev/null)

    if [ -n "$api_sessions" ] && echo "$api_sessions" | jq -e '.sessions | length > 0' > /dev/null 2>&1; then
        local count=$(echo "$api_sessions" | jq '.sessions | length')

        echo "Recent Codex sessions for $project:"
        echo ""
        for i in $(seq 0 $((count - 1))); do
            local sid=$(echo "$api_sessions" | jq -r ".sessions[$i].session_id")
            local nick=$(echo "$api_sessions" | jq -r ".sessions[$i].nickname // empty")
            local updated=$(echo "$api_sessions" | jq -r ".sessions[$i].updated_at // .sessions[$i].started_at // empty")
            local mod=""
            if [ -n "$updated" ]; then
                mod=$(date -j -f "%Y-%m-%dT%H:%M:%S" "${updated%%.*}" "+%Y-%m-%d %H:%M" 2>/dev/null || echo "${updated:0:16}")
            fi
            printf "  %2d) %s  %-14s %s\n" $((i+1)) "$mod" "${nick:---}" "$sid"
        done

        echo ""
        read -p "Pick a session (1-${count}), or q to cancel: " choice

        if [[ "$choice" == "q" || -z "$choice" ]]; then
            return 0
        fi

        local idx=$((choice - 1))
        if [ $idx -ge 0 ] && [ $idx -lt $count ]; then
            local session_id=$(echo "$api_sessions" | jq -r ".sessions[$idx].session_id")
            local nick=$(echo "$api_sessions" | jq -r ".sessions[$idx].nickname // empty")
            echo "Resuming: ${nick:+$nick }($session_id)"
            "$codeks_bin" resume "$session_id"
        else
            echo "Invalid selection"
            return 1
        fi
    else
        # Fallback: local Codex transcript files, scoped by payload.cwd.
        # Nicknames are not stored in the transcript, so this path mirrors cr's
        # API-unavailable behavior with "--" in the nickname column.
        if [ ! -d "$codex_sessions_root" ]; then
            echo "No Codex sessions found for $(pwd)"
            return 1
        fi

        local rows
        rows=$(python3 - "$(pwd)" "$codex_sessions_root" <<'PY' 2>/dev/null
import json
import os
import sys
from pathlib import Path

cwd = sys.argv[1]
root = Path(sys.argv[2])
matches = []

for path in root.rglob("*.jsonl"):
    try:
        stat = path.stat()
        with path.open("r", encoding="utf-8") as fh:
            first = fh.readline()
        payload = json.loads(first).get("payload", {})
        if payload.get("cwd") != cwd:
            continue
        session_id = payload.get("id") or ""
        if not session_id:
            continue
        matches.append((stat.st_mtime, session_id, str(path)))
    except Exception:
        continue

for mtime, session_id, path in sorted(matches, reverse=True)[:5]:
    print(f"{mtime}\t{session_id}\t{path}")
PY
)

        local count=$(printf '%s\n' "$rows" | sed '/^$/d' | wc -l | tr -d ' ')
        if [ "$count" -eq 0 ]; then
            echo "No Codex sessions found for $(pwd)"
            return 1
        fi

        echo "Recent Codex sessions for $project (API unavailable, names may be missing):"
        echo ""
        for i in $(seq 1 "$count"); do
            local row sid path mod
            row=$(printf '%s\n' "$rows" | sed -n "${i}p")
            sid=$(printf '%s' "$row" | cut -f2)
            path=$(printf '%s' "$row" | cut -f3-)
            mod=$(stat -f "%Sm" -t "%Y-%m-%d %H:%M" "$path")
            printf "  %2d) %s  %-14s %s\n" "$i" "$mod" "--" "$sid"
        done

        echo ""
        read -p "Pick a session (1-${count}), or q to cancel: " choice

        if [[ "$choice" == "q" || -z "$choice" ]]; then
            return 0
        fi

        local idx=$((choice))
        if [ $idx -ge 1 ] && [ $idx -le $count ]; then
            local row session_id
            row=$(printf '%s\n' "$rows" | sed -n "${idx}p")
            session_id=$(printf '%s' "$row" | cut -f2)
            echo "Resuming: $session_id"
            "$codeks_bin" resume "$session_id"
        else
            echo "Invalid selection"
            return 1
        fi
    fi
}

# Companion to `cr` for Codex sessions. `cdr` shows a small khef-backed recent
# picker; `cdr xenia` resumes the most recent codex session with that nickname.
alias cdr="codexresume"
