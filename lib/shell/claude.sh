#!/bin/bash
#
# claude.sh — Claude Code session helpers.
#
# Sourced automatically by `khef.sh`. Can also be sourced directly:
#   source ~/projects/khef-labs/khef/lib/shell/claude.sh
#
# Provides:
#   - `clauderesume` / `cr`  — list or resume Claude Code sessions for the
#                              current project, using khef's session DB for
#                              nicknames.
#
# Assistant-agnostic helpers (`kfr`, `kf`, `kv`, `clearname`, `kcr` / `kfcr`) live in
# `khef.sh`. Codex equivalents live in `codex.sh`.

# Fall back when khef.sh hasn't initialized these yet (allows sourcing this
# file directly for back-compat).
: "${KHEF_DIR:=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
: "${KHEF_API:=${KHEF_API_URL:-http://localhost:3201}}"
source "$(dirname "${BASH_SOURCE[0]}")/active-resume-guard.sh"

# Resume a recent Claude Code session for the current project.
# Usage: clauderesume [nickname-or-prefix]
#   clauderesume        # list top 5 sessions, pick interactively
#   clauderesume leann  # resume latest session with nickname "leann"
#   clauderesume a1b2   # resume first session matching ID prefix (min 4 chars)
clauderesume() {
    trap 'echo ""; return 0' INT
    local prefix="${1:-}"
    local encoded=$(pwd | sed 's|/|-|g')
    local sessions_dir="$HOME/.claude/projects/$encoded"
    local project=$(basename "$(pwd)")
    local api="$KHEF_API/api"

    if [ ! -d "$sessions_dir" ]; then
        echo "No sessions found for $(pwd)"
        return 1
    fi

    # If a prefix was given, try nickname first, then session ID prefix
    if [ -n "$prefix" ]; then
        # Try nickname lookup via the indexed /api/sessions list (DESC by recency).
        # Prefer the most recent session in this project; fall back to most recent across projects.
        local nick_match=""
        nick_match=$(curl -sf "$api/sessions?nickname=$prefix&assistant=claude-code&limit=50" 2>/dev/null \
            | jq -r --arg project "$project" '
                (.sessions // []) as $all
                | ($all | map(select(.project.handle == $project))) as $scoped
                | (if ($scoped | length) > 0 then $scoped else $all end)
                | (first // {})
                | .id // empty')

        if [ -n "$nick_match" ]; then
            khef_confirm_active_resume "$KHEF_API" claude-code "$nick_match" || return 1
            echo "Resuming: $prefix ($nick_match)"
            claude --resume "$nick_match"
            return
        fi

        # Fall back to session ID prefix match
        if [ ${#prefix} -lt 4 ]; then
            echo "No session matching nickname or prefix: $prefix"
            return 1
        fi
        local match=$(ls -t "$sessions_dir"/*.jsonl 2>/dev/null \
            | xargs -I{} basename {} .jsonl \
            | grep -i "^${prefix}" \
            | head -1)
        if [ -z "$match" ]; then
            echo "No session matching nickname or prefix: $prefix"
            return 1
        fi
        khef_confirm_active_resume "$KHEF_API" claude-code "$match" || return 1
        echo "Resuming: $match"
        claude --resume "$match"
        return
    fi

    # List mode: this exact cwd's transcript directory is authoritative for
    # membership. The cwd may not map to a registered khef project, while its
    # Claude transcript directory still exists and contains resumable sessions.
    # Skip Task-tool subagents, then ask the API only to enrich those local IDs.
    local rows
    rows=$(python3 - "$sessions_dir" "${BASH_SOURCE[0]%/*}/session-model.py" <<'PY' 2>/dev/null
import sys
from datetime import datetime
from pathlib import Path

root = Path(sys.argv[1])
import runpy
latest_settings = runpy.run_path(sys.argv[2])["latest_settings"]
matches = []
for path in root.glob("*.jsonl"):
    if path.name.startswith("agent-"):
        continue
    try:
        matches.append((path.stat().st_mtime, path.stem, str(path)))
    except OSError:
        continue

for mtime, session_id, path in sorted(matches, reverse=True)[:5]:
    modified = datetime.fromtimestamp(mtime).strftime("%Y-%m-%d %H:%M")
    try:
        model_label = latest_settings(path, "claude-code")
    except OSError:
        model_label = ""
    print(f"{modified}\t{session_id}\t{path}\t{model_label}")
PY
)

    local count=$(printf '%s\n' "$rows" | sed '/^$/d' | wc -l | tr -d ' ')
    if [ "$count" -eq 0 ]; then
        echo "No sessions found for $(pwd)"
        return 1
    fi

    local session_ids api_sessions api_available=0
    session_ids=$(printf '%s\n' "$rows" | cut -f2 | paste -sd, -)
    # Local discovery already established exact cwd membership. Include hidden
    # projects so their explicitly requested session IDs can still be enriched.
    api_sessions=$(curl -sf --connect-timeout 1 --max-time 3 "$api/sessions?assistant=claude-code&session_ids=$session_ids&limit=$count&includeHidden=true" 2>/dev/null || true)
    if [ -n "$api_sessions" ] && printf '%s' "$api_sessions" | jq -e '.sessions | arrays' > /dev/null 2>&1; then
        api_available=1
    fi

    if [ "$api_available" -eq 1 ]; then
        echo "Recent sessions for $project:"
    else
        echo "Recent sessions for $project (API unavailable, names may be missing):"
    fi
    echo ""

    local display_rows=""
    for i in $(seq 1 "$count"); do
        local row sid mod nick
        row=$(printf '%s\n' "$rows" | sed -n "${i}p")
        mod=$(printf '%s' "$row" | cut -f1)
        sid=$(printf '%s' "$row" | cut -f2)
        nick=""
        if [ "$api_available" -eq 1 ]; then
            nick=$(printf '%s' "$api_sessions" | jq -r --arg sid "$sid" \
                '[.sessions[]? | select(.id == $sid) | .nickname][0] // empty' 2>/dev/null)
        fi
        local model_label
        model_label=$(printf '%s' "$row" | cut -f4)
        if [ -z "$model_label" ] && [ "$api_available" -eq 1 ]; then
            model_label=$(printf '%s' "$api_sessions" | jq -r --arg sid "$sid" \
                '[.sessions[]? | select(.id == $sid)][0] | "\(.current_model // "model unknown") \(.reasoning_effort // "effort unknown")"' 2>/dev/null)
        fi
        printf "  %2d) %s  %-14s %s  %s\n" "$i" "$mod" "${nick:---}" "$sid" "${model_label:-model unknown; effort unknown}"

        local display_row
        display_row=$(printf '%s\t%s' "$sid" "$nick")
        if [ -z "$display_rows" ]; then
            display_rows="$display_row"
        else
            display_rows="${display_rows}"$'\n'"${display_row}"
        fi
    done

    echo ""
    read -p "Pick a session (1-${count}), or q to cancel: " choice

    if [[ "$choice" == "q" || -z "$choice" ]]; then
        return 0
    fi

    local idx=$((choice))
    if [ $idx -ge 1 ] && [ $idx -le $count ]; then
        local selected session_id nick
        selected=$(printf '%s\n' "$display_rows" | sed -n "${idx}p")
        session_id=$(printf '%s' "$selected" | cut -f1)
        nick=$(printf '%s' "$selected" | cut -f2)
        khef_confirm_active_resume "$KHEF_API" claude-code "$session_id" || return 1
        echo "Resuming: ${nick:+$nick }($session_id)"
        claude --resume "$session_id"
    else
        echo "Invalid selection"
        return 1
    fi
}

alias cr="clauderesume"
