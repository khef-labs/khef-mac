#!/usr/bin/env bash
# Own the Claude-side voice capability reporter for one Claude process.
#
# Claude can start more than one logical session under the same process (for
# example, /clear). Watching only the owner PID is therefore insufficient: the
# old reporter would remain alive and keep advertising the old session. The
# SessionStart hook calls `start`, which replaces any reporter previously
# registered for the same Claude PID. SessionEnd calls `stop`.

set -uo pipefail

ACTION="${1:-}"
OWNER_PID="${2:-${PPID:-0}}"
API="${3:-${KHEF_API_URL:-${KHEF_API:-http://localhost:3201}}}"
MARKER_DIR="${KHEF_HOOK_MARKER_DIR:-/tmp/khef-hooks}"
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPORTER="$SCRIPT_DIR/voice-capability-reporter.sh"
MARKER="$MARKER_DIR/voice-reporter-$OWNER_PID.pid"

valid_pid() {
  case "${1:-}" in
    ''|*[!0-9]*) return 1 ;;
    *) [ "$1" -gt 1 ] 2>/dev/null ;;
  esac
}

# Never kill an arbitrary process through a stale or forged marker. A PID is
# ours only while its process command still names the reporter executable.
stop_managed_reporter() {
  [ -f "$MARKER" ] || return 0

  local pid command
  pid=$(sed -n '1p' "$MARKER" 2>/dev/null || true)
  if valid_pid "$pid" && kill -0 "$pid" 2>/dev/null; then
    command=$(ps -p "$pid" -o command= 2>/dev/null || true)
    case "$command" in
      *"$REPORTER"*) kill "$pid" 2>/dev/null || true ;;
    esac
  fi
  rm -f "$MARKER"
}

case "$ACTION" in
  start)
    INPUT=$(cat)
    SID=$(printf '%s' "$INPUT" | jq -r '.session_id // empty' 2>/dev/null)
    FPATH=$(printf '%s' "$INPUT" | jq -r '.transcript_path // empty' 2>/dev/null)
    if [ -z "$SID" ] || [ -z "$FPATH" ] || ! valid_pid "$OWNER_PID"; then
      exit 0
    fi

    mkdir -p "$MARKER_DIR"
    stop_managed_reporter

    "$REPORTER" "$SID" "$FPATH" claude-code "$OWNER_PID" "$API" \
      >/dev/null 2>&1 &
    reporter_pid=$!

    # Publish ownership atomically so SessionEnd and the next SessionStart see
    # either the old complete marker or the new complete marker, never a torn
    # PID. The reporter may exit after a failed readiness preflight; a stale
    # marker is harmless and removed by the next lifecycle event.
    tmp="$MARKER.tmp.$$"
    printf '%s\n' "$reporter_pid" > "$tmp"
    mv -f "$tmp" "$MARKER"
    ;;

  stop)
    valid_pid "$OWNER_PID" || exit 0
    stop_managed_reporter
    ;;

  *)
    echo "usage: $0 start|stop [owner_pid] [api]" >&2
    exit 2
    ;;
esac

exit 0
