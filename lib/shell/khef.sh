#!/bin/bash
#
# khef.sh — assistant-agnostic Khef shell helpers.
#
# Source this from ~/.bash_profile or ~/.zshrc:
#   source ~/projects/khef-labs/khef/lib/shell/khef.sh
#
# This file owns:
#   - Shared paths and API/UI base URLs
#   - Generic aliases: kfr, kf, kv
#   - `clearname`                  — clear iTerm2 khef/claude/codex user vars
#   - `kcr`                        — open this repo's khef project in the
#                                    code-review page in your browser
#   - Best-effort sourcing of sibling assistant-specific helpers
#     (`claude.sh`, `codex.sh`) when they exist
#
# Assistant-specific helpers live next to this file:
#   claude.sh  — `clauderesume` / `cr`     (Claude Code session picker)
#   codex.sh   — `codexresume`  / `cdr`    (Codex session picker)
#   codeks.sh  — Codex launch wrapper      (NOT sourced — invoked as a binary)
#
# Use `kfr` after editing any of these to pick up changes without restarting
# the terminal.

KHEF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
KHEF_API="${KHEF_API_URL:-http://localhost:3201}"
KHEF_UI="${KHEF_UI_URL:-http://localhost:5174}"

# Re-source khef + sibling helpers without restarting the terminal.
alias kfr="source $KHEF_DIR/lib/shell/khef.sh"

# Project utilities exposed by the repo.
alias kf="$KHEF_DIR/scripts/kf-edit.sh"
alias kv="$KHEF_DIR/scripts/voice/kf-voice.sh"

# Clear the iTerm2 session badge variables (khef_*, plus historical claude_*
# and codex_* aliases). Useful when you want to "wipe" a tab's identity.
clearname() {
    local sid="${ITERM_SESSION_ID#*:}"
    if [ -z "$sid" ]; then
        echo "Not running in iTerm2 (ITERM_SESSION_ID not set)"
        return 1
    fi
    for v in khef_nickname khef_session khef_session_short khef_badge \
             claude_nickname claude_session claude_session_short claude_badge \
             codex_nickname codex_session codex_session_short codex_badge; do
        printf '\033]1337;SetUserVar=%s=\007' "$v" > /dev/tty 2>/dev/null || true
        osascript \
            -e 'tell application "iTerm2"' \
            -e 'repeat with w in windows' \
            -e 'repeat with t in tabs of w' \
            -e 'repeat with s in sessions of t' \
            -e "if id of s is \"$sid\" then" \
            -e "tell s to set variable named \"user.$v\" to \"\"" \
            -e 'end if' \
            -e 'end repeat' \
            -e 'end repeat' \
            -e 'end repeat' \
            -e 'end tell' >/dev/null 2>&1 || true
    done
}

# kcr — open the current repo's khef project in the Code Review page.
#
# Resolves the project by:
#   1. Walking up from $PWD to find the nearest git root.
#   2. GET $KHEF_API/api/projects → match a project whose `path` field
#      (with `~` expanded) equals the repo root.
#
# If no match, prints a helpful error with suggestions. The URL is opened
# with `open` on macOS, `xdg-open` on Linux, otherwise printed for the user
# to click.
#
# Usage:
#   kcr                  # open code-review for repo at $PWD
#   kcr --print          # print the URL instead of opening it
#   kfcr                 # same thing, kf-prefixed alias
kcr() {
    local print_only=0
    if [ "${1:-}" = "--print" ] || [ "${1:-}" = "-p" ]; then
        print_only=1
    fi

    local repo_root
    repo_root=$(git rev-parse --show-toplevel 2>/dev/null)
    if [ -z "$repo_root" ]; then
        echo "kcr: not inside a git repository (cwd: $(pwd))" >&2
        return 1
    fi

    local projects_json
    projects_json=$(curl -sf "$KHEF_API/api/projects" 2>/dev/null)
    if [ -z "$projects_json" ]; then
        echo "kcr: could not reach khef API at $KHEF_API" >&2
        echo "     is the dev API running? (npm run dev:api)" >&2
        return 1
    fi

    # Match by `path` (after expanding leading `~`) against the repo root.
    # jq builds the comparison; tilde expansion happens in jq so we don't
    # have to shell-escape paths with spaces.
    local match
    match=$(printf '%s' "$projects_json" \
        | jq -r --arg root "$repo_root" --arg home "$HOME" '
            (.projects // []) as $ps
            | $ps
            | map(. + {
                _resolved_path: (
                    if (.path // "") | startswith("~/")
                    then $home + ((.path // "")[1:])
                    elif (.path // "") == "~"
                    then $home
                    else (.path // "")
                    end
                )
              })
            | map(select(._resolved_path == $root))
            | .[0]
            | if . == null then "" else "\(.id)\t\(.handle)" end
        ' 2>/dev/null)

    if [ -z "$match" ]; then
        echo "kcr: no khef project matches repo root $repo_root" >&2
        echo "     set a project's path to this directory, or create one:" >&2
        echo "     $KHEF_UI/projects" >&2
        return 1
    fi

    local project_id project_handle
    project_id=$(printf '%s' "$match" | cut -f1)
    project_handle=$(printf '%s' "$match" | cut -f2)

    local url="$KHEF_UI/projects/$project_id/code-review"

    if [ "$print_only" -eq 1 ]; then
        printf '%s\n' "$url"
        return 0
    fi

    echo "Opening code review for $project_handle ($project_id)"
    if command -v open >/dev/null 2>&1; then
        open "$url"
    elif command -v xdg-open >/dev/null 2>&1; then
        xdg-open "$url" >/dev/null 2>&1 &
    else
        printf '%s\n' "$url"
    fi
}

# kf-prefixed alias so the helper sits alongside kf / kv / kfr.
alias kfcr="kcr"

# Source assistant-specific helpers when present. Each file is self-contained
# and uses `KHEF_DIR`/`KHEF_API` set above.
for _khef_helper in claude.sh codex.sh; do
    if [ -f "$KHEF_DIR/lib/shell/$_khef_helper" ]; then
        # shellcheck source=/dev/null
        source "$KHEF_DIR/lib/shell/$_khef_helper"
    fi
done
unset _khef_helper
