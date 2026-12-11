#!/usr/bin/env bash
# codeks — Launch Codex CLI with khef session registration (codex khef session).
#
# Launches `codex` and discovers the transcript held open by its process.
# Once found, registers it with khef using the
# real session UUID from session_meta.payload.id (no synthetic UUIDs).
#
# Usage: codeks [codex args...]
#        codeks --install    Add 'codeks' alias to shell profile
#
# All arguments after the script name are passed through to codex.

set -euo pipefail

SCRIPT_PATH="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
API="${KHEF_API_URL:-http://localhost:3201}"
CODEX_SESSIONS_ROOT="$HOME/.codex/sessions"

# --- Install mode ---
if [[ "${1:-}" == "--install" ]]; then
  profile="$HOME/.bash_profile"
  [[ "$(basename "${SHELL:-bash}")" == "zsh" ]] && profile="$HOME/.zshrc"

  alias_line="alias codeks='${SCRIPT_PATH}'"

  if grep -qF "$SCRIPT_PATH" "$profile" 2>/dev/null; then
    echo "codeks: alias already installed in $profile"
    exit 0
  fi

  if grep -qF "alias codeks=" "$profile" 2>/dev/null; then
    existing="$(grep "alias codeks=" "$profile")"
    echo "WARNING: existing codeks alias found in $profile:"
    echo "  $existing"
    echo "Replacing with: $alias_line"
    sed -i '' "s|^alias codeks=.*|${alias_line}|" "$profile"
    echo "codeks: alias updated in $profile"
    exit 0
  fi

  echo "" >> "$profile"
  echo "# khef codeks — launch codex with session registration" >> "$profile"
  echo "$alias_line" >> "$profile"
  echo "codeks: alias added to $profile (restart terminal or: source $profile)"
  exit 0
fi

# --- Preflight ---
if ! command -v codex &>/dev/null; then
  echo "Error: codex not found in PATH"
  exit 1
fi

# --- Nickname/session resolution for `codeks resume <name>` ---
# Codex's own `resume` subcommand only knows session UUIDs. Translate khef
# nicknames here so `codeks resume erica` works the same way `cr briny` does
# for claude. Bare UUIDs and the no-arg interactive form pass straight through.

# Resolve a khef nickname to the most recent codex session UUID.
# Echoes the UUID on success, nothing on miss. Returns an error if the lookup fails.
resolve_codex_nickname() {
  local nick="${1:-}"
  [ -z "$nick" ] && return 0
  curl -fsSG "$API/api/session-identities/resolve/for-resume" --data-urlencode "nickname=$nick" \
    --data 'assistant=codex-cli' |
    python3 -c 'import json, sys; print(json.load(sys.stdin)["session_id"] or "")'
}

RESUME_SESSION_ID=""

# A leading option belongs to Codex's picker (for example -c or --last),
# rather than naming a Khef identity. Context helpers append -c even when
# the caller supplied only `resume`.
if [[ "${1:-}" == "resume" && -n "${2:-}" && "${2:-}" != -* ]]; then
  # Pass through full UUIDs and any 8+ hex-char prefix unchanged.
  if [[ "$2" =~ ^[0-9a-f-]{8,}$ ]]; then
    RESUME_SESSION_ID="$2"
  else
    nick="$2"
    if ! resolved=$(resolve_codex_nickname "$nick"); then
      echo "codeks: failed to look up nickname '$nick' in Khef." >&2
      exit 1
    fi
    if [ -n "$resolved" ]; then
      printf "\033[0;90mResuming codex session: \033[1;36m%s\033[0m (%s)\n" "$nick" "$resolved"
      # Rewrite the args so the rest of the script + codex see the UUID.
      set -- "resume" "$resolved" "${@:3}"
      RESUME_SESSION_ID="$resolved"
    else
      printf "\033[1;31mERROR: No codex session found for nickname '%s'.\033[0m\n" "$nick" >&2
      printf "\033[0;90mTip: run \033[1mcodeks resume\033[0;90m with no name for the interactive picker.\033[0m\n" >&2
      exit 1
    fi
  fi
fi

source "$(dirname "${BASH_SOURCE[0]}")/active-resume-guard.sh"
if [ -n "$RESUME_SESSION_ID" ]; then
  khef_confirm_active_resume "$API" codex-cli "$RESUME_SESSION_ID" || exit 1
fi

CWD="$(pwd)"
TERM_SID="${ITERM_SESSION_ID:-}"
TERM_SID="${TERM_SID##*:}"
STATUS_FILE="${TMPDIR:-/tmp}/khef-codex-session-$$.env"
# The Codex process closes its transcript between writes, so lsof cannot be
# the only discovery path. Birth time keeps an older session in the same cwd
# from being mistaken for this launch when its transcript is updated.
TIME_MARKER="${TMPDIR:-/tmp}/khef-codex-marker-$$"
DISCOVERY_LOCK_HELD=0
DISCOVERY_PID=""
HEARTBEAT_INTERVAL_S="${KHEF_CODEX_HEARTBEAT_S:-30}"

# Read a JSON field from stdin using python3 (always present on macOS).
# Returns empty on any parse failure.
json_field() {
  python3 -c "import sys, json
try:
  data = json.loads(sys.stdin.read())
  parts = '$1'.split('.')
  for p in parts:
    if data is None: break
    data = data.get(p) if isinstance(data, dict) else None
  print(data if isinstance(data, str) else '')
except Exception:
  pass" 2>/dev/null || true
}

set_iterm_user_var() {
  local name="$1"
  local value="${2:-}"
  [ -z "$value" ] && return 0

  local encoded
  encoded=$(printf '%s' "$value" | base64 | tr -d '\n')
  printf '\033]1337;SetUserVar=%s=%s\007' "$name" "$encoded" > /dev/tty 2>/dev/null || true
}

update_iterm_session_vars() {
  local session_id="$1"
  local nickname="$2"
  local short_session_id="${session_id%%-*}"
  local badge=""

  if [ -n "$nickname" ]; then
    badge="$nickname ($short_session_id)"
  fi

  set_iterm_user_var "khef_session" "$session_id"
  set_iterm_user_var "khef_session_short" "$short_session_id"
  set_iterm_user_var "khef_nickname" "$nickname"
  set_iterm_user_var "khef_badge" "$badge"

  # Existing iTerm profiles interpolate these historical Claude variable names.
  set_iterm_user_var "claude_session" "$session_id"
  set_iterm_user_var "claude_session_short" "$short_session_id"
  set_iterm_user_var "claude_nickname" "$nickname"
  set_iterm_user_var "claude_badge" "$badge"

  set_iterm_user_var "codex_session" "$session_id"
  set_iterm_user_var "codex_session_short" "$short_session_id"
  set_iterm_user_var "codex_nickname" "$nickname"
  set_iterm_user_var "codex_badge" "$badge"
}

# Serializing fresh launches in one cwd makes birth-time discovery attributable
# even when Codex closes its JSONL between writes and native hooks are disabled.
# lockf uses a kernel lock on an inherited descriptor: a killed wrapper releases
# it automatically, with no stale-owner file or cleanup race.
release_discovery_lock() {
  [ "$DISCOVERY_LOCK_HELD" -eq 1 ] || return 0
  exec 9>&-
  DISCOVERY_LOCK_HELD=0
}

acquire_discovery_lock() {
  local lock_root="${TMPDIR:-/tmp}/khef-codeks-launch-locks"
  local key
  local timeout="${KHEF_CODEKS_LOCK_WAIT_S:-20}"
  [[ "$timeout" =~ ^[1-9][0-9]*$ ]] || timeout=20
  mkdir -p "$lock_root"
  key=$(printf '%s' "$CWD" | shasum -a 256 | cut -d' ' -f1)
  exec 9> "$lock_root/$key.lock"
  DISCOVERY_LOCK_HELD=1
  if ! lockf -s -t "$timeout" 9; then
    release_discovery_lock
    echo "codeks: waited ${timeout}s for another launch in $CWD to identify its transcript; try again after that session starts or exits." >&2
    return 1
  fi
  : > "$TIME_MARKER"
}

find_codex_session_file_by_id() {
  local wanted="$1"
  [ -z "$wanted" ] && return 0
  [ -d "$CODEX_SESSIONS_ROOT" ] || return 0

  find "$CODEX_SESSIONS_ROOT" -type f -name '*.jsonl' -print0 2>/dev/null | python3 -c '
import json
import sys

wanted = sys.argv[1].lower()
paths = [p.decode() for p in sys.stdin.buffer.read().split(b"\0") if p]
prefix_matches = []

for path in paths:
    try:
        with open(path, "r", encoding="utf-8") as fh:
            first = fh.readline()
        session_id = str(json.loads(first).get("payload", {}).get("id", "")).lower()
    except Exception:
        continue
    if session_id == wanted:
        print(path)
        raise SystemExit(0)
    if session_id.startswith(wanted):
        prefix_matches.append(path)

if len(prefix_matches) == 1:
    print(prefix_matches[0])
' "$wanted"
}

register_session_file() {
  local match="$1"
  [ -f "$match" ] || return 1

  local body
  body=$(printf '{"file_path":"%s","pid":%d' "$match" "$$")
  if [ -n "$TERM_SID" ]; then
    body="${body},\"terminal_session_id\":\"${TERM_SID}\""
  fi
  body="${body}}"

  local response
  response=$(curl -sf -X POST "$API/api/active-sessions/register-codex" \
    -H "Content-Type: application/json" \
    -d "$body" 2>/dev/null) || return 1

  local session_id nickname
  session_id=$(printf '%s' "$response" | json_field "session_id")
  nickname=$(printf '%s' "$response" | json_field "nickname")
  [ -n "$session_id" ] || return 1

  heartbeat_loop "$session_id" "$match" "$HEARTBEAT_INTERVAL_S" &
  local heartbeat_pid=$!

  # Voice-reply capability lease. Deliberately a SEPARATE loop from the
  # heartbeat above: that one runs unconditionally to keep the session marked
  # active, while this one renews only while the Khef voice hooks are verified
  # present and trusted. Merging them would make an ordinary heartbeat renew a
  # capability the hooks can no longer honour.
  #
  # Launching it here — after session discovery, off the live hooks/list
  # preflight the reporter performs — is what avoids the bootstrap deadlock:
  # the capability does not wait on a first marked prompt that the Voice app
  # would refuse to send without a capability.
  # Resolved from THIS file rather than $KHEF_DIR: codeks.sh is also sourced
  # standalone, where that variable is not set and would abort under `set -u`.
  local voice_reporter_pid=""
  local reporter
  reporter="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/voice-capability-reporter.sh"
  if [ -x "$reporter" ]; then
    # $$ and $API are passed EXPLICITLY, and both matter:
    #
    #  - $$ is the top-level codeks shell even when this function runs inside
    #    the backgrounded `discover_session`. The reporter cannot use $PPID: on
    #    the discovery path its parent is that subshell, which exits as soon as
    #    registration finishes, so the reporter would quit on its first tick.
    #    Resume runs on the main shell and would have masked the bug.
    #  - $API comes from KHEF_API_URL here, while the reporter's own fallback
    #    reads KHEF_API. Leaving it implicit meant a non-default API registered
    #    the session on one server and renewed capability against another.
    "$reporter" "$session_id" "$match" codex-cli "$$" "$API" &
    voice_reporter_pid=$!
  fi

  {
    echo "KHEF_SESSION_ID=$session_id"
    echo "KHEF_NICKNAME=$nickname"
    echo "KHEF_SESSION_FILE=$match"
    echo "KHEF_HEARTBEAT_PID=$heartbeat_pid"
    [ -n "$voice_reporter_pid" ] && echo "KHEF_VOICE_REPORTER_PID=$voice_reporter_pid"
  } > "$STATUS_FILE"

  export KHEF_SESSION_ID="$session_id"
  export KHEF_NICKNAME="$nickname"
  export KHEF_SESSION_FILE="$match"

  update_iterm_session_vars "$session_id" "$nickname"
  return 0
}

# Keep trying a known transcript until the API accepts it. The API is often
# still starting when a terminal session is resumed; a one-shot attempt leaves
# the Codex process alive but permanently absent from Khef UI and Voice.
register_session_with_retry() {
  set +e
  local match="$1"

  while kill -0 "$$" 2>/dev/null; do
    if register_session_file "$match"; then return 0; fi
    sleep 5
  done
  return 1
}

# --- Background heartbeat: keep the session marked active in khef ---
# Codex has no per-prompt hook (Claude Code's UserPromptSubmit re-heartbeats
# on every prompt). Without this loop, a single scanner miss on the API side
# can mark the session inactive until the user restarts codex. The interval
# is configurable via KHEF_CODEX_HEARTBEAT_S (default 30s).
heartbeat_loop() {
  set +e
  local sid="$1"
  local file_path="$2"
  local interval="$3"
  local body

  while kill -0 "$$" 2>/dev/null && sleep "$interval"; do
    kill -0 "$$" 2>/dev/null || break
    body=$(printf '{"session_id":"%s","file_path":"%s","pid":%d' "$sid" "$file_path" "$$")
    if [ -n "$TERM_SID" ]; then
      body="${body},\"terminal_session_id\":\"${TERM_SID}\""
    fi
    body="${body}}"
    curl -sf -X POST "$API/api/active-sessions/heartbeat" \
      -H "Content-Type: application/json" \
      -d "$body" > /dev/null 2>&1 || true
  done
}

# --- Background discovery: find this run's Codex JSONL and register it ---
discover_session() {
  set +e  # don't let pipefail/errexit kill the watcher
  local cwd="$1"
  local elapsed=0
  local poll=1

  # Run for the wrapper's lifetime. A transcript can appear while the API is
  # offline, and registration must resume once the API comes back.
  while true; do
    sleep "$poll"
      # The wrapper can be SIGKILLed while this background process holds the
      # discovery lock. Exit so its inherited FD closes automatically.
      kill -0 "$$" 2>/dev/null || return 0
    elapsed=$((elapsed + poll))
    # Gentle backoff so we don't hammer the filesystem
    if [ "$elapsed" -ge 10 ]; then poll=5
    elif [ "$elapsed" -ge 4 ]; then poll=2
    fi

    local match="" child f meta_cwd
    # A recently modified transcript in the same cwd may belong to another
    # session. Only register a transcript actually open in our Codex child.
    while IFS= read -r child; do
      while IFS= read -r f; do
        [[ "$f" == "$CODEX_SESSIONS_ROOT"/*.jsonl && -f "$f" ]] || continue
        meta_cwd=$(head -n1 "$f" 2>/dev/null | json_field "payload.cwd")
        if [ "$meta_cwd" = "$cwd" ]; then
          match="$f"
          break
        fi
      done < <(lsof -Fn -p "$child" 2>/dev/null | sed -n 's/^n//p')
      [ -n "$match" ] && break
    done < <(pgrep -P "$$" 2>/dev/null)

    if [ -z "$match" ]; then
      # A fresh Codex transcript may already be closed when lsof runs. The
      # per-cwd launch lock ensures this wrapper is the only codeks process
      # creating a new transcript after its marker. Birth time excludes older
      # sessions still writing in the same directory.
      match=$(find "$CODEX_SESSIONS_ROOT" -type f -name '*.jsonl' -newer "$TIME_MARKER" -print0 2>/dev/null | python3 -c '
import json, os, sys

marker, cwd = sys.argv[1:]
born = os.stat(marker).st_birthtime
matches = []
for raw in sys.stdin.buffer.read().split(b"\0"):
    if not raw:
        continue
    path = os.fsdecode(raw)
    try:
        if os.stat(path).st_birthtime < born:
            continue
        with open(path, encoding="utf-8") as fh:
            payload = json.loads(fh.readline()).get("payload", {})
        if payload.get("cwd") == cwd and payload.get("originator") != "codex_exec":
            matches.append(path)
    except (OSError, ValueError, TypeError):
        continue
if len(matches) == 1:
    print(matches[0])
' "$TIME_MARKER" "$cwd")
    fi

    [ -z "$match" ] && continue

    release_discovery_lock
    register_session_with_retry "$match"
    return 0
  done
}

# --- Cleanup ---
cleanup() {
  if [ -n "$DISCOVERY_PID" ]; then
    kill "$DISCOVERY_PID" 2>/dev/null || true
  fi
  release_discovery_lock
  if [ -f "$STATUS_FILE" ]; then
    local sid nick heartbeat_pid voice_reporter_pid
    sid=$(grep '^KHEF_SESSION_ID=' "$STATUS_FILE" | cut -d= -f2- || true)
    nick=$(grep '^KHEF_NICKNAME=' "$STATUS_FILE" | cut -d= -f2- || true)
    heartbeat_pid=$(grep '^KHEF_HEARTBEAT_PID=' "$STATUS_FILE" | cut -d= -f2- || true)
    voice_reporter_pid=$(grep '^KHEF_VOICE_REPORTER_PID=' "$STATUS_FILE" | cut -d= -f2- || true)
    if [ -n "${heartbeat_pid:-}" ]; then
      kill "$heartbeat_pid" 2>/dev/null || true
    fi
    # The reporter also self-exits when its parent dies, so this is belt and
    # braces for a clean shutdown rather than the only stop condition.
    if [ -n "${voice_reporter_pid:-}" ]; then
      kill "$voice_reporter_pid" 2>/dev/null || true
    fi
    if [ -n "${sid:-}" ]; then
      curl -sf -X POST "$API/api/active-sessions/$sid/deactivate" \
        -H "Content-Type: application/json" > /dev/null 2>&1 || true
      if [ -n "${nick:-}" ]; then
        printf "\033[0;90mCodex session: %s | nickname: \033[1;36m%s\033[0m\n" "$sid" "$nick"
      else
        printf "\033[0;90mCodex session: %s\033[0m\n" "$sid"
      fi
    fi
    rm -f "$STATUS_FILE"
  fi
  rm -f "$TIME_MARKER"
}

trap cleanup EXIT
trap 'cleanup; exit 130' INT
trap 'cleanup; exit 143' TERM

# --- Main ---
if ! curl -sf "$API/health" > /dev/null 2>&1; then
  printf "\033[1;33mWarning: khef API not reachable at %s — Codex registration will retry in the background.\033[0m\n" "$API"
fi

if [ -n "$RESUME_SESSION_ID" ]; then
  resume_file=$(find_codex_session_file_by_id "$RESUME_SESSION_ID")
  if [ -n "$resume_file" ]; then
    register_session_with_retry "$resume_file" &
    DISCOVERY_PID=$!
  else
    acquire_discovery_lock
    discover_session "$CWD" &
    DISCOVERY_PID=$!
    release_discovery_lock
  fi
else
  acquire_discovery_lock
  discover_session "$CWD" &
  DISCOVERY_PID=$!
  release_discovery_lock
fi

# Hand the TTY to Codex. Discovery, registration, and deactivation all run
# out of band; the TUI is never touched.
codex "$@"
