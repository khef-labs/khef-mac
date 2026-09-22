#!/usr/bin/env bash
set -euo pipefail

SOURCE_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
TMP=$(mktemp -d)
trap 'if [ -f "$TMP/marker/voice-reporter-$$.pid" ]; then kill "$(cat "$TMP/marker/voice-reporter-$$.pid")" 2>/dev/null || true; fi; [ -n "${FOREIGN_PID:-}" ] && kill "$FOREIGN_PID" 2>/dev/null || true; rm -rf "$TMP"' EXIT

cp "$SOURCE_DIR/claude-voice-capability-hook.sh" "$TMP/claude-voice-capability-hook.sh"
cat > "$TMP/voice-capability-reporter.sh" <<'SCRIPT'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$KHEF_TEST_REPORTER_LOG"
trap 'exit 0' TERM INT
while :; do sleep 1; done
SCRIPT
chmod +x "$TMP/claude-voice-capability-hook.sh" "$TMP/voice-capability-reporter.sh"

export KHEF_HOOK_MARKER_DIR="$TMP/marker"
export KHEF_TEST_REPORTER_LOG="$TMP/reporter.log"
HOOK="$TMP/claude-voice-capability-hook.sh"

payload() {
  printf '{"session_id":"%s","transcript_path":"%s"}' "$1" "$2"
}

wait_dead() {
  local pid="$1" attempt=0 state
  while kill -0 "$pid" 2>/dev/null; do
    state=$(ps -p "$pid" -o state= 2>/dev/null | tr -d ' ' || true)
    case "$state" in ''|Z*) return 0 ;; esac
    attempt=$((attempt + 1))
    [ "$attempt" -lt 300 ] || { echo "process $pid did not stop" >&2; return 1; }
    sleep 0.01
  done
}

wait_for_log() {
  local needle="$1" attempt=0
  while ! grep -Fq "$needle" "$KHEF_TEST_REPORTER_LOG" 2>/dev/null; do
    attempt=$((attempt + 1))
    [ "$attempt" -lt 100 ] || { echo "reporter did not log: $needle" >&2; return 1; }
    sleep 0.01
  done
}

# First SessionStart launches one reporter with the explicit Claude owner PID.
payload session-one /tmp/one.jsonl | "$HOOK" start "$$" http://localhost:3201
MARKER="$KHEF_HOOK_MARKER_DIR/voice-reporter-$$.pid"
test -f "$MARKER"
FIRST=$(cat "$MARKER")
kill -0 "$FIRST"
wait_for_log 'session-one /tmp/one.jsonl claude-code'

# /clear reuses the Claude PID. A second SessionStart must replace the first
# reporter, not let the stale session keep renewing beside the new one.
payload session-two /tmp/two.jsonl | "$HOOK" start "$$" http://localhost:3201
SECOND=$(cat "$MARKER")
test "$FIRST" != "$SECOND"
wait_dead "$FIRST"
kill -0 "$SECOND"
wait_for_log 'session-two /tmp/two.jsonl claude-code'

# SessionEnd stops the current reporter and removes its ownership marker.
"$HOOK" stop "$$" http://localhost:3201
wait_dead "$SECOND"
test ! -e "$MARKER"

# A stale/forged PID marker must never authorize killing an unrelated process.
sleep 30 &
FOREIGN_PID=$!
mkdir -p "$KHEF_HOOK_MARKER_DIR"
printf '%s\n' "$FOREIGN_PID" > "$MARKER"
payload session-three /tmp/three.jsonl | "$HOOK" start "$$" http://localhost:3201
kill -0 "$FOREIGN_PID"
THIRD=$(cat "$MARKER")
test "$THIRD" != "$FOREIGN_PID"
"$HOOK" stop "$$" http://localhost:3201
wait_dead "$THIRD"

echo "claude voice capability hook: all tests passed"
