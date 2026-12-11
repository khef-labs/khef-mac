#!/bin/bash
#
# codex.sh — Codex CLI session helpers (resume and context sizes).
#
# Sourced automatically by `khef.sh`. Provides:
#   - `codexresume` / `cdr`  — list or resume Codex sessions for the current
#                              project, using khef's session DB for nicknames.
#   - `codeks500` / `codeks1m` — launch or resume with larger context windows.
#
# The `codeks` launch wrapper lives at `codeks.sh` and is invoked as a binary,
# not sourced.

: "${KHEF_DIR:=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
: "${KHEF_API:=${KHEF_API_URL:-http://localhost:3201}}"

# Launch through the Khef wrapper so session registration still works. Keep
# the context flags after user arguments so `resume <nickname>` is resolved by
# codeks before Codex receives its own configuration options.
codeks500() {
    if [[ "$#" -eq 1 && "$1" == "resume" ]]; then
        codexresume -c model_context_window=500000 \
            -c model_auto_compact_token_limit=450000
        return
    fi
    "$KHEF_DIR/lib/shell/codeks.sh" "$@" \
        -c model_context_window=500000 \
        -c model_auto_compact_token_limit=450000
}

codeks1m() {
    if [[ "$#" -eq 1 && "$1" == "resume" ]]; then
        codexresume -c model_context_window=1000000 \
            -c model_auto_compact_token_limit=900000
        return
    fi
    "$KHEF_DIR/lib/shell/codeks.sh" "$@" \
        -c model_context_window=1000000 \
        -c model_auto_compact_token_limit=900000
}

# Resume a recent Codex session for the current project.
# Usage: codexresume [nickname-or-prefix] [Codex options...]
#   codexresume        # list top 5 codex sessions, pick interactively
#   codexresume xenia  # resume latest codex session with nickname "xenia"
#   codexresume a1b2   # resume first session matching ID prefix
codexresume() {
    trap 'echo ""; return 0' INT
    local prefix=""
    if [[ -n "${1:-}" && "$1" != -* ]]; then
        prefix="$1"
        shift
    fi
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
                | .id // empty' 2>/dev/null)

        if [ -n "$nick_match" ]; then
            echo "Resuming: $prefix ($nick_match)"
            "$codeks_bin" resume "$nick_match" "$@"
            return
        fi

        if [[ "$prefix" =~ ^[0-9a-fA-F-]{4,}$ ]]; then
            local prefix_match=""
            prefix_match=$(curl -sf "$api/sessions?project=$project&assistant=codex-cli&session_id=$prefix&limit=1&sort=updated_at&order=desc" 2>/dev/null \
                | jq -r '.sessions[0].id // empty' 2>/dev/null)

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
                "$codeks_bin" resume "$prefix_match" "$@"
                return
            fi
        fi

        "$codeks_bin" resume "$prefix" "$@"
        return
    fi

    # List mode: local transcripts are authoritative for project membership.
    # A cwd such as ~/projects/school may not be a registered khef project, so
    # querying the API with project=school can exclude valid rows whose
    # project_dir is known but project_id is null. Discover exact-cwd sessions
    # locally, then use the API only to enrich those IDs with nicknames.
    if [ ! -d "$codex_sessions_root" ]; then
        echo "No Codex sessions found for $(pwd)"
        return 1
    fi

    local rows
    rows=$(python3 - "$(pwd)" "$codex_sessions_root" "${BASH_SOURCE[0]%/*}/session-model.py" <<'PY' 2>/dev/null
import json
import os
import sys
from datetime import datetime
from pathlib import Path

cwd = sys.argv[1]
root = Path(sys.argv[2])
import runpy
latest_settings = runpy.run_path(sys.argv[3])["latest_settings"]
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
    modified = datetime.fromtimestamp(mtime).strftime("%Y-%m-%d %H:%M")
    try:
        model_label = latest_settings(path, "codex-cli")
    except OSError:
        model_label = ""
    print(f"{modified}\t{session_id}\t{path}\t{model_label}")
PY
)

    local count=$(printf '%s\n' "$rows" | sed '/^$/d' | wc -l | tr -d ' ')
    if [ "$count" -eq 0 ]; then
        echo "No Codex sessions found for $(pwd)"
        return 1
    fi

    local session_ids api_sessions api_available=0
    session_ids=$(printf '%s\n' "$rows" | cut -f2 | paste -sd, -)
    # Local discovery already established exact cwd membership. Include hidden
    # projects so their explicitly requested session IDs can still be enriched.
    api_sessions=$(curl -sf --connect-timeout 1 --max-time 3 "$api/sessions?assistant=codex-cli&session_ids=$session_ids&limit=$count&includeHidden=true" 2>/dev/null || true)
    if [ -n "$api_sessions" ] && printf '%s' "$api_sessions" | jq -e '.sessions | arrays' > /dev/null 2>&1; then
        api_available=1
    fi

    if [ "$api_available" -eq 1 ]; then
        echo "Recent Codex sessions for $project:"
    else
        echo "Recent Codex sessions for $project (API unavailable, names may be missing):"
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
        echo "Resuming: ${nick:+$nick }($session_id)"
        "$codeks_bin" resume "$session_id" "$@"
    else
        echo "Invalid selection"
        return 1
    fi
}

# Companion to `cr` for Codex sessions. `cdr` shows a small khef-backed recent
# picker; `cdr xenia` resumes the most recent codex session with that nickname.
alias cdr="codexresume"
