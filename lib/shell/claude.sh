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
# Assistant-agnostic helpers (`kfr`, `kf`, `kv`, `clearname`, `kcr`) live in
# `khef.sh`. Codex equivalents live in `codex.sh`.

# Fall back when khef.sh hasn't initialized these yet (allows sourcing this
# file directly for back-compat).
: "${KHEF_DIR:=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
: "${KHEF_API:=${KHEF_API_URL:-http://localhost:3201}}"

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
        nick_match=$(curl -sf "$api/sessions?nickname=$prefix&limit=50" 2>/dev/null \
            | jq -r --arg project "$project" '
                (.sessions // []) as $all
                | ($all | map(select(.project.handle == $project))) as $scoped
                | (if ($scoped | length) > 0 then $scoped else $all end)
                | (first // {})
                | .session_id // empty')

        if [ -n "$nick_match" ]; then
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
        echo "Resuming: $match"
        claude --resume "$match"
        return
    fi

    # List mode: fetch sessions with nicknames from API, fall back to local files.
    # Restrict to claude-code sessions (cr resumes via `claude --resume`, so codex
    # sessions don't belong and also show no Claude nickname). Over-fetch, then drop
    # subagent (Task-tool) transcripts — their session_id starts with "agent-" and
    # they never get a nickname — and keep the 5 most recent real sessions so the
    # list isn't crowded out by codex/subagent noise.
    local api_sessions=""
    api_sessions=$(curl -sf "$api/sessions?project=$project&assistant=claude-code&limit=50&sort=started_at&order=desc" 2>/dev/null)
    api_sessions=$(echo "$api_sessions" | jq '{sessions: ([.sessions[] | select(.session_id | startswith("agent-") | not)][0:5])}' 2>/dev/null)

    if [ -n "$api_sessions" ] && echo "$api_sessions" | jq -e '.sessions | length > 0' > /dev/null 2>&1; then
        local count=$(echo "$api_sessions" | jq '.sessions | length')

        echo "Recent sessions for $project:"
        echo ""
        for i in $(seq 0 $((count - 1))); do
            local sid=$(echo "$api_sessions" | jq -r ".sessions[$i].session_id")
            local nick=$(echo "$api_sessions" | jq -r ".sessions[$i].nickname // empty")
            local started=$(echo "$api_sessions" | jq -r ".sessions[$i].started_at // empty")
            local mod=""
            if [ -n "$started" ]; then
                mod=$(date -j -f "%Y-%m-%dT%H:%M:%S" "${started%%.*}" "+%Y-%m-%d %H:%M" 2>/dev/null || echo "${started:0:16}")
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
            claude --resume "$session_id"
        else
            echo "Invalid selection"
            return 1
        fi
    else
        # Fallback: local file listing (API unavailable). Skip subagent
        # transcripts (agent-*.jsonl) so the list matches the API path.
        local files=($(ls -t "$sessions_dir"/*.jsonl 2>/dev/null | grep -v '/agent-' | head -5))
        if [ ${#files[@]} -eq 0 ]; then
            echo "No sessions found for $(pwd)"
            return 1
        fi

        echo "Recent sessions for $project (API unavailable, names may be missing):"
        echo ""
        for i in "${!files[@]}"; do
            local sid=$(basename "${files[$i]}" .jsonl)
            local mod=$(stat -f "%Sm" -t "%Y-%m-%d %H:%M" "${files[$i]}")
            printf "  %2d) %s  %-14s %s\n" $((i+1)) "$mod" "--" "$sid"
        done

        echo ""
        read -p "Pick a session (1-${#files[@]}), or q to cancel: " choice

        if [[ "$choice" == "q" || -z "$choice" ]]; then
            return 0
        fi

        local idx=$((choice - 1))
        if [ $idx -ge 0 ] && [ $idx -lt ${#files[@]} ]; then
            local session_id=$(basename "${files[$idx]}" .jsonl)
            echo "Resuming: $session_id"
            claude --resume "$session_id"
        else
            echo "Invalid selection"
            return 1
        fi
    fi
}

alias cr="clauderesume"
