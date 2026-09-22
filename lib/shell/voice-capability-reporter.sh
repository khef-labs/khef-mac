#!/usr/bin/env bash
# Khef voice-reply capability reporter.
#
# Renews a short LEASE telling khef that this session can actually return a
# spoken reply. The Voice app offers to wait for a reply only while the lease is
# live, so the lease must mean "the machinery is working right now", not "it was
# installed once".
#
# WHY THIS IS A SEPARATE LOOP
#
# Renewing from the UserPromptSubmit hook does not work: renewal-on-prompt is a
# usage pattern, not a cadence. A healthy session sitting idle would lapse, and
# because the Voice client refuses to send while the capability is absent, there
# would be no way to produce the prompt that renews it. That is a deadlock, so
# renewal must be independent of user activity.
#
# For the same reason the ordinary khef active-session heartbeat must NOT renew
# this. That heartbeat fires whether or not the voice hooks exist, so if it
# could renew the lease, uninstalling the hooks would leave the capability
# advertised forever. Only this reporter sends voice_reply_version.
#
# READINESS IS RE-PROVEN, NOT REMEMBERED
#
# Every cycle re-verifies that the exact Khef voice handlers are present and, on
# Codex, trusted. An installer having once succeeded is not authority: hooks get
# edited, disabled, or lose trust, and the capability must follow reality within
# one lease.
#
# Usage:
#   voice-capability-reporter.sh <session_id> <file_path> [assistant] [owner_pid] [api]
#
# Fail-open for the agent: this never blocks a turn. But a failed cycle is not a
# renewal, so the lease lapses on its own.

set -uo pipefail

SESSION_ID="${1:-}"
FILE_PATH="${2:-}"
ASSISTANT="${3:-claude-code}"
# The process whose death ends this reporter. Passed EXPLICITLY because $PPID is
# wrong here: normal Codex registration runs inside a backgrounded
# `discover_session`, which exits the moment it finishes registering. A reporter
# watching its own parent would see that subshell die and quit on its first
# tick — while resume, which runs on the main shell, would appear to work.
OWNER_PID="${4:-${PPID:-1}}"
# Passed explicitly so the reporter cannot renew against a different server than
# the one the session registered with. codeks resolves its API from
# KHEF_API_URL; this script's own fallback reads KHEF_API. Those are different
# variables, and a non-default API silently split them.
API="${5:-${KHEF_API:-http://localhost:3201}}"

if [ -z "$SESSION_ID" ] || [ -z "$FILE_PATH" ]; then
  echo "usage: $0 <session_id> <file_path> [assistant] [owner_pid] [api]" >&2
  exit 2
fi

# 30s cadence against a 90s TTL: three consecutive misses lapse the lease.
# Changing this without changing VOICE_REPLY_CAPABILITY_TTL_MS in
# apps/api/src/services/active-sessions.ts breaks that relationship.
INTERVAL_S="${KHEF_VOICE_REPORT_S:-30}"
# Contract version these hooks implement. Bump only when the arm/complete wire
# contract changes, so an old installed hook cannot pass itself off as current.
VOICE_REPLY_VERSION=1

# Diagnostic from the last readiness check, for callers that want to know WHY a
# session is not advertising. One of: ok, no-hooks, partial-hooks, untrusted,
# malformed-config, no-parser, unknown.
LAST_REASON="unknown"

# ── Readiness ────────────────────────────────────────────────────────────

# Claude: both Khef voice handlers must still be present in settings.json.
# Matched by the endpoint each posts to rather than the whole command string,
# which carries machine-specific paths and changes for unrelated reasons.
claude_ready() {
  local settings="$HOME/.claude/settings.json"
  if [ ! -f "$settings" ]; then
    LAST_REASON="no-hooks"
    return 1
  fi
  local out
  out=$(python3 -c '
import json, sys
try:
    with open(sys.argv[1]) as fh:
        hooks = json.load(fh).get("hooks", {})
except Exception:
    print("malformed-config")
    sys.exit(1)

def posts_to(event, endpoint):
    for group in hooks.get(event, []):
        for h in group.get("hooks", []):
            if endpoint in (h.get("command") or ""):
                return True
    return False

arm = posts_to("UserPromptSubmit", "/api/voice/exchanges/arm")
done = posts_to("Stop", "/api/voice/exchanges/complete")

# Both halves are required. Arm without complete leaves an exchange reserved
# and never answered; complete without arm can never claim one.
if arm and done:
    print("ok")
    sys.exit(0)
print("partial-hooks" if (arm or done) else "no-hooks")
sys.exit(1)
' "$settings" 2>/dev/null)
  local rc=$?
  LAST_REASON="${out:-unknown}"
  return $rc
}

# Codex: ask the live parser what it actually loaded.
#
# `codex app-server proxy` is NOT usable here — it only forwards to a running
# daemon's control socket, which codeks never starts; it fails with "failed to
# connect to socket". `codex app-server` itself speaks JSON-RPC over stdio
# (--listen stdio:// is the default), so this owns a real parser process for the
# length of one check.
#
# The parser's own verdict is the only reliable source: a hooks config can be
# syntactically valid, discovered, and still never run because it is untrusted,
# and Codex emits no log line when it skips an untrusted hook.
codex_ready() {
  local out
  # stdin is held open between the two requests — the server needs time to
  # answer initialize before hooks/list arrives, and closing stdin immediately
  # drops the second response entirely.
  out=$(
    {
      printf '%s\n' '{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"clientInfo":{"name":"khef-voice-reporter","version":"1"}}}'
      sleep 1
      printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"hooks/list","params":{}}'
      sleep 3
    } | timeout 20 codex app-server 2>/dev/null
  )

  if [ -z "$out" ]; then
    LAST_REASON="no-parser"
    return 1
  fi

  # Response passed via ARGV, not stdin. A `python3 - <<'PY'` heredoc hands the
  # SCRIPT to stdin, so sys.stdin.read() returns empty and every check silently
  # passed on nothing — the bug that made this whole branch inert.
  local verdict
  verdict=$(python3 -c '
import json, sys

raw = sys.argv[1]
result = None
for line in raw.splitlines():
    line = line.strip()
    if not line:
        continue
    try:
        msg = json.loads(line)
    except Exception:
        continue
    if isinstance(msg, dict) and msg.get("id") == 1 and "result" in msg:
        result = msg["result"]
        break

if result is None:
    print("no-parser")
    sys.exit(1)

# hooks/list returns one entry per cwd, each with hooks/warnings/errors.
entries = result.get("data") or []
hooks, errors = [], []
for entry in entries:
    hooks.extend(entry.get("hooks") or [])
    errors.extend(entry.get("errors") or [])

if errors and not hooks:
    print("malformed-config")
    sys.exit(1)

def find(event_substr, endpoint):
    for h in hooks:
        if not isinstance(h, dict):
            continue
        name = str(h.get("eventName") or h.get("event_name") or "").lower()
        cmd = str(h.get("command") or "")
        if event_substr in name and endpoint in cmd:
            return h
    return None

arm = find("userpromptsubmit", "/api/voice/exchanges/arm")
done = find("stop", "/api/voice/exchanges/complete")

if not arm or not done:
    print("partial-hooks" if (arm or done) else "no-hooks")
    sys.exit(1)

# Trust is the failure mode that produces NO output at all: discovery succeeds,
# the hook is listed, and it silently never runs.
for h in (arm, done):
    trust = str(h.get("trustStatus") or h.get("trust_status") or "").lower()
    if trust != "trusted":
        print("untrusted")
        sys.exit(1)
    if h.get("enabled") is False:
        print("untrusted")
        sys.exit(1)

print("ok")
sys.exit(0)
' "$out" 2>/dev/null)
  local rc=$?
  LAST_REASON="${verdict:-unknown}"
  return $rc
}

is_ready() {
  case "$ASSISTANT" in
    codex-cli) codex_ready ;;
    *)         claude_ready ;;
  esac
}

# ── Report ───────────────────────────────────────────────────────────────

report() {
  local body
  # Built with jq rather than printf: FILE_PATH is attacker-adjacent free text
  # (a path chosen elsewhere) and string-interpolating it into JSON breaks on a
  # quote or backslash. jq is already a hook dependency.
  body=$(jq -cn \
    --arg sid "$SESSION_ID" \
    --arg fp "$FILE_PATH" \
    --argjson ver "$VOICE_REPLY_VERSION" \
    '{session_id: $sid, file_path: $fp, voice_reply_version: $ver}') || return 1

  curl -sf --connect-timeout 2 --max-time 5 \
    -X POST "$API/api/active-sessions/heartbeat" \
    -H 'Content-Type: application/json' \
    -d "$body" >/dev/null 2>&1
}

# One cycle, exposed so tests can drive it without the loop.
cycle() {
  if is_ready; then
    report
    return $?
  fi
  return 1
}

# Sourced for testing: define the functions, run nothing.
[ -n "${KHEF_VOICE_REPORTER_LIB:-}" ] && return 0

# PREFLIGHT ONCE, THEN DECIDE WHETHER TO LOOP AT ALL.
#
# Dormant has to cost nothing. Looping regardless of readiness meant every
# ordinary Codex session — including one with no Khef hooks installed at all —
# spawned a fresh `codex app-server` probe every 30s forever while renewing
# nothing. A session that cannot advertise should exit, not wait.
#
# Startup states are terminal: hooks are installed by an installer, and
# installation (or granting trust) is not something this process can wait out.
# The launcher runs again next session, which is when a newly installed hook
# gets noticed.
if ! is_ready; then
  # Diagnostic goes to stderr for the launcher, and to a file the installer and
  # `khef doctor`-style tooling can read without racing the process.
  printf 'khef voice capability: not advertising (%s)\n' "$LAST_REASON" >&2
  if [ -n "${KHEF_VOICE_STATUS_FILE:-}" ]; then
    printf '%s\n' "$LAST_REASON" > "$KHEF_VOICE_STATUS_FILE" 2>/dev/null || true
  fi
  exit 0
fi

# Ready: advertise immediately so the capability is live now rather than one
# interval from now — the Voice app may be looking at this session already.
report

while true; do
  sleep "$INTERVAL_S"

  # Exit with the session. When the assistant goes, renewal stops and the
  # capability lapses within one TTL without anything having to clear it.
  kill -0 "$OWNER_PID" 2>/dev/null || exit 0

  # Still re-verified every cycle, but only from a ready starting point: this
  # catches a hook REMOVED or de-trusted mid-session, which must stop
  # advertising within one lease. It is not a wait-for-installation poll.
  cycle
done
