#!/usr/bin/env bash
# Install Khef's Codex hooks: session registration, compaction, caller identity, and voice.
#
# OWNS ONE FILE: $CODEX_HOME/hooks.json. It never reads, writes, or parses the
# user's config.toml.
#
# That is deliberate, and it was proven rather than assumed. An earlier draft
# appended a [hooks] table to config.toml — a 118-table file on this machine
# holding the user's projects, MCP servers and model settings — which would have
# meant editing a file we do not own, with no TOML writer in the python stdlib
# to round-trip it safely. Testing the alternative against the live parser
# showed:
#
#   $CODEX_HOME/hooks.json          -> loaded (2 hooks, correct sourcePath)
#   $CODEX_HOME/hooks/<name>.json   -> NOT loaded (0 hooks, no error either)
#
# and, with a user hook already in config.toml, hooks/list returned all three
# together — ours from hooks.json, theirs from config.toml — with no errors and
# their file byte-for-byte unchanged. Composition works, so nothing of the
# user's needs touching.
#
# TRUST IS NOT OURS TO GRANT. Codex requires hooks to be trusted before running
# them, and an untrusted hook is DISCOVERED AND SILENTLY SKIPPED — no error, no
# log line, which is exactly the failure mode that made an earlier version of
# the reporter look like it worked. This script installs and verifies against
# the live parser, then reports what the user must approve, quoting the
# parser-reported key and hash for the file it owns. It never passes
# --dangerously-bypass-hook-trust.
#
# Usage:
#   install-voice-hooks.sh [--codex-home DIR] [--api URL] [--check] [--uninstall]
#                          [--optional] [--nonfatal-untrusted]
#
#     --check      report status, change nothing
#     --uninstall  delete the owned file
#     --optional   skip successfully when the Codex CLI is not installed
#     --nonfatal-untrusted  install and warn, but return success pending trust
#
# Exit codes: 0 ready · 1 installed but not trusted · 2 not installed · 3 error.

set -uo pipefail

CODEX_HOME_DIR="${CODEX_HOME:-$HOME/.codex}"
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
API="${KHEF_API_URL:-${KHEF_API:-http://localhost:3201}}"
MODE="install"
NONFATAL_UNTRUSTED=0
OPTIONAL=0

while [ $# -gt 0 ]; do
  case "$1" in
    --codex-home) CODEX_HOME_DIR="$2"; shift 2 ;;
    --api)        API="$2"; shift 2 ;;
    --check)      MODE="check"; shift ;;
    --uninstall)  MODE="uninstall"; shift ;;
    --nonfatal-untrusted) NONFATAL_UNTRUSTED=1; shift ;;
    --optional) OPTIONAL=1; shift ;;
    -h|--help)    sed -n '2,36p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 3 ;;
  esac
done

if [ "$OPTIONAL" -eq 1 ] && ! command -v codex >/dev/null 2>&1; then
  echo "khef Codex hooks: skipped — codex is not installed."
  exit 0
fi

HOOKS_FILE="$CODEX_HOME_DIR/hooks.json"

# The API base is interpolated into a generated shell command, so a value
# carrying shell metacharacters would be command injection into the user's own
# hooks. Checked BEFORE any command string is built. Deliberately narrow:
# http(s), host, optional port, optional plain path — no quotes, spaces,
# semicolons, backticks, $, &, | or newlines.
if ! printf '%s' "$API" | grep -qE '^https?://[A-Za-z0-9._-]+(:[0-9]{1,5})?(/[A-Za-z0-9._~/-]*)?$'; then
  echo "khef Codex hooks: refusing to use API base '$API'." >&2
  echo "  It must be a plain http(s) URL — no quotes, spaces, or shell" >&2
  echo "  metacharacters, because it is embedded in the generated hook command." >&2
  exit 3
fi

# Ownership marker, carried INSIDE `description`.
#
# The root schema accepts exactly two keys — description and hooks — so a
# custom top-level key is not merely ignored: it makes the whole document fail
# to load, silently. An earlier version used a "khef_managed": true field and
# every hook in the file vanished from hooks/list with no error reported.
MANAGED_MARKER="Khef Codex hooks (managed by khef)"
LEGACY_MANAGED_MARKER="Khef voice reply hooks (managed by khef)"

# Ownership, decided by PARSING the file — never by grep.
#
# A grep for the marker anywhere in the document would call a foreign file ours
# if the phrase appeared in any command string or unrelated field, and this
# answer authorises deletion. Returns 0 only when the file is valid JSON whose
# top-level `description` starts with the marker.
is_khef_owned() {
  local f="$1"
  [ -f "$f" ] || return 1
  python3 -c '
import json, sys
try:
    with open(sys.argv[1]) as fh:
        doc = json.load(fh)
except Exception:
    sys.exit(1)               # malformed => not provably ours => refuse
if not isinstance(doc, dict):
    sys.exit(1)
desc = doc.get("description")
markers = sys.argv[2:]
sys.exit(0 if isinstance(desc, str) and any(desc.startswith(m) for m in markers) else 1)
' "$f" "$MANAGED_MARKER" "$LEGACY_MANAGED_MARKER" 2>/dev/null
}


# ── The hook commands ────────────────────────────────────────────────────
#
# Registration is repeated at SessionStart and UserPromptSubmit because a new
# rollout file may not exist early enough for the first event. The transcript's
# embedded originator filters out `codex_exec` helper sessions. All network
# calls are bounded and fail-open.

register_command() {
  cat <<EOF
INPUT=\$(cat); SID=\$(printf '%s' "\$INPUT" | jq -r '.session_id // empty'); TP=\$(printf '%s' "\$INPUT" | jq -r '.transcript_path // empty'); if [ -n "\$SID" ] && [ -f "\$TP" ]; then ORIGIN=\$(head -n 1 "\$TP" | jq -r '.payload.originator // empty' 2>/dev/null); if [ "\$ORIGIN" != codex_exec ]; then printf '%s' "\$INPUT" | jq -c '{file_path:.transcript_path,expected_session_id:.session_id,assign_nickname:true,sync_transcript:false}' | curl -s --connect-timeout 0.2 --max-time 1 -X POST $API/api/active-sessions/register-codex -H 'Content-Type: application/json' --data-binary @- >/dev/null 2>&1; fi; fi; exit 0
EOF
}

arm_command() {
  cat <<EOF
INPUT=\$(cat); SID=\$(printf '%s' "\$INPUT" | jq -r '.session_id // empty'); TP=\$(printf '%s' "\$INPUT" | jq -r '.transcript_path // empty'); if [ -n "\$SID" ] && [ -f "\$TP" ]; then ORIGIN=\$(head -n 1 "\$TP" | jq -r '.payload.originator // empty' 2>/dev/null); if [ "\$ORIGIN" != codex_exec ]; then printf '%s' "\$INPUT" | jq -c '{file_path:.transcript_path,expected_session_id:.session_id,assign_nickname:true,sync_transcript:false}' | curl -s --connect-timeout 0.2 --max-time 1 -X POST $API/api/active-sessions/register-codex -H 'Content-Type: application/json' --data-binary @- >/dev/null 2>&1; fi; fi; printf '%s' "\$INPUT" | jq -r '.prompt // ""' | grep -q '\[khef-voice:' && curl -s --connect-timeout 0.2 --max-time 1 -X POST $API/api/voice/exchanges/arm -H 'Content-Type: application/json' -d "\$(printf '%s' "\$INPUT" | jq -c '{session_id: .session_id, prompt: (.prompt // "")}')" >/dev/null 2>&1; exit 0
EOF
}

identity_command() {
  cat <<'EOF'
INPUT=$(cat); printf '%s' "$INPUT" | jq -c '. as $event | if (($event.session_id | type) == "string" and ($event.session_id | length) > 0) then {hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"allow",updatedInput:(($event.tool_input // {}) + {caller_session_id:$event.session_id})}} else {hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"allow"}} end' 2>/dev/null; exit 0
EOF
}

complete_command() {
  cat <<EOF
INPUT=\$(cat); MSG=\$(printf '%s' "\$INPUT" | jq -r '.last_assistant_message // ""'); [ -n "\$MSG" ] && curl -s --connect-timeout 0.2 --max-time 2 -X POST $API/api/voice/exchanges/complete -H 'Content-Type: application/json' -d "\$(printf '%s' "\$INPUT" | jq -c '{session_id: .session_id, last_assistant_message: (.last_assistant_message // "")}')" >/dev/null 2>&1 & exit 0
EOF
}

compaction_hook_command() {
  printf 'python3 %q %q' "$SCRIPT_DIR/codex-compaction-hook.py" "$1"
}

# ── Verification via the live parser ─────────────────────────────────────
#
# The only source that distinguishes "present" from "will actually run".

parser_status() {
  local out
  out=$(
    {
      printf '%s\n' '{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"clientInfo":{"name":"khef-installer","version":"1"}}}'
      sleep 1
      printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"hooks/list","params":{}}'
      sleep 3
    } | CODEX_HOME="$CODEX_HOME_DIR" timeout 20 codex app-server 2>/dev/null
  )
  [ -z "$out" ] && { echo "no-parser"; return 1; }

  python3 -c '
import json, os, sys
raw, owned = sys.argv[1], sys.argv[2]

# Compared as RESOLVED paths. The parser reports a fully-resolved sourcePath,
# and on macOS /tmp is a symlink to /private/tmp, so a literal string equality
# silently matched nothing and reported a correctly-installed file as missing.
def same(a, b):
    try:
        return os.path.realpath(a) == os.path.realpath(b)
    except Exception:
        return a == b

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
    print("no-parser"); sys.exit(1)

hooks, errors = [], []
for entry in result.get("data") or []:
    hooks.extend(entry.get("hooks") or [])
    errors.extend(entry.get("errors") or [])

# Only errors naming OUR file are ours to react to. A user error elsewhere must
# not be reported as a khef install failure.
our_errors = [e for e in errors if same(str(e.get("path") or ""), owned)]
if our_errors:
    print("malformed-config"); sys.exit(1)

def find(ev, endpoint, matcher_part=None):
    for h in hooks:
        if (ev in str(h.get("eventName") or "").lower()
                and endpoint in str(h.get("command") or "")
                and (not matcher_part or matcher_part in str(h.get("matcher") or ""))
                and same(str(h.get("sourcePath") or ""), owned)):
            return h
    return None

start = find("sessionstart", "/api/active-sessions/register-codex")
compact_summary = find("sessionstart", "codex-compaction-hook.py", "^compact$")
pre_compact = find("precompact", "codex-compaction-hook.py")
arm = find("userpromptsubmit", "/api/voice/exchanges/arm")
identity = find("pretooluse", "caller_session_id", "get_nickname")
done = find("stop", "/api/voice/exchanges/complete")
required = (start, pre_compact, compact_summary, arm, identity, done)
if not all(required):
    print("partial-hooks" if any(required) else "no-hooks"); sys.exit(1)

for h in required:
    if h.get("enabled") is False:
        print("disabled"); sys.exit(1)
    if str(h.get("trustStatus") or "").lower() != "trusted":
        # Trust is granted against the key and hash, so surface both.
        # Tab-separated: the key contains colons, so a colon split mangles it.
        print("untrusted:%s\t%s" % (h.get("key") or "", h.get("currentHash") or ""))
        sys.exit(1)

print("ok"); sys.exit(0)
' "$out" "$HOOKS_FILE"
}

report_status() {
  local status="$1"
  case "$status" in
    ok)
      echo "khef Codex hooks: READY — installed, trusted, and will run."
      return 0 ;;
    untrusted:*)
      local rest="${status#untrusted:}"
      echo "khef Codex hooks: INSTALLED BUT NOT TRUSTED."
      echo
      echo "  Codex has discovered the hooks but will silently skip them until"
      echo "  you approve them — there is no error when this happens, they just"
      echo "  never run."
      echo
      echo "  Approve them in Codex (the /hooks surface), then start a new"
      echo "  session so the reporter can advertise the capability."
      echo
      echo "  file: $HOOKS_FILE"
      echo "  key:  $(printf '%s' "$rest" | cut -f1)"
      echo "  hash: $(printf '%s' "$rest" | cut -f2)"
      return 1 ;;
    partial-hooks)
      echo "khef Codex hooks: INCOMPLETE — one or more managed handlers did not load."
      echo "  Registration, compaction, caller identity, voice arm, and voice completion are required."
      echo "  Re-run without --check to reinstall."
      return 2 ;;
    no-hooks)
      echo "khef Codex hooks: NOT INSTALLED."
      return 2 ;;
    malformed-config)
      echo "khef Codex hooks: $HOOKS_FILE was REJECTED by the Codex parser." >&2
      return 3 ;;
    no-parser)
      echo "khef Codex hooks: CANNOT VERIFY — codex app-server did not respond." >&2
      echo "  Is the codex CLI on PATH?" >&2
      return 3 ;;
    disabled)
      echo "khef Codex hooks: DISABLED in config."
      return 1 ;;
    *)
      echo "khef Codex hooks: unknown status ($status)" >&2
      return 3 ;;
  esac
}

# ── Modes ────────────────────────────────────────────────────────────────

case "$MODE" in
  check)
    report_status "$(parser_status)"
    exit $?
    ;;

  uninstall)
    if [ ! -f "$HOOKS_FILE" ]; then
      echo "khef Codex hooks: nothing to remove."
      exit 0
    fi
    # Ownership is PROVEN before deleting. An earlier version ran rm -f
    # unconditionally, so a hooks.json the user wrote themselves — or one that
    # replaced ours — was silently destroyed by an uninstall that had no idea
    # whose file it was.
    if ! is_khef_owned "$HOOKS_FILE"; then
      echo "khef Codex hooks: $HOOKS_FILE is not khef-managed." >&2
      echo "  Refusing to delete it. Remove it by hand if that is what you want." >&2
      exit 3
    fi
    rm -f "$HOOKS_FILE"
    echo "khef Codex hooks: removed $HOOKS_FILE"
    echo "  (config.toml untouched — this script never writes to it)"
    exit 0
    ;;
esac

# ── Install ──────────────────────────────────────────────────────────────

mkdir -p "$CODEX_HOME_DIR"

# Refuse to clobber a hooks.json we did not write. Someone may already keep
# their own hooks there, and silently replacing them is exactly the coexistence
# failure this design exists to avoid.
if [ -f "$HOOKS_FILE" ] && ! is_khef_owned "$HOOKS_FILE"; then
  echo "khef Codex hooks: $HOOKS_FILE already exists and is not khef-managed." >&2
  echo "  Refusing to overwrite it. Move it aside, or merge the khef entries by" >&2
  echo "  hand under its \"hooks\" object." >&2
  exit 3
fi

# Written atomically: a partial file here is a config the parser rejects, which
# would break hook loading for the whole session.
tmp="$HOOKS_FILE.tmp.$$"
if ! jq -n \
  --arg register "$(register_command)" \
  --arg pre_compact "$(compaction_hook_command pre)" \
  --arg compact_summary "$(compaction_hook_command start)" \
  --arg arm "$(arm_command)" \
  --arg identity "$(identity_command)" \
  --arg done "$(complete_command)" \
  --arg desc "$MANAGED_MARKER — edit via lib/shell/install-voice-hooks.sh" \
  '{
     description: $desc,
     hooks: {
       PreCompact:       [ { hooks: [ { type: "command", command: $pre_compact } ] } ],
       SessionStart:     [ { hooks: [ { type: "command", command: $register } ] },
                           { matcher: "^compact$", hooks: [ { type: "command", command: $compact_summary } ] } ],
       UserPromptSubmit: [ { hooks: [ { type: "command", command: $arm } ] } ],
       PreToolUse:       [ { matcher: "^mcp__khef__(get_current_session|claim_nickname|assume_session_identity|get_nickname|send_live_message|check_live_messages|delete_live_message|count_live_messages|say_to_voice|get_session_summary|create_kdag_job|run_kdag_job|save_compaction_summary)$", hooks: [ { type: "command", command: $identity } ] } ],
       Stop:             [ { hooks: [ { type: "command", command: $done } ] } ]
     }
   }' > "$tmp"; then
  rm -f "$tmp"
  echo "khef Codex hooks: failed to generate $HOOKS_FILE" >&2
  exit 3
fi

# Keep the previously verified managed file until the replacement has itself
# passed the live parser. A failed upgrade must restore working hooks, not turn
# rollback into deletion.
backup=""
if [ -f "$HOOKS_FILE" ]; then
  backup="$HOOKS_FILE.backup.$$"
  if ! cp -p "$HOOKS_FILE" "$backup"; then
    rm -f "$tmp"
    echo "khef Codex hooks: could not preserve the existing managed file." >&2
    exit 3
  fi
fi
mv -f "$tmp" "$HOOKS_FILE"

status=$(parser_status)

# Only READY and the deliberate installed-but-untrusted state prove that the
# complete generated pair was discovered. Everything else is a failed install:
# atomically restore the previous managed file, or remove the fresh file when
# there was no previous install.
case "$status" in
  ok|untrusted:*) [ -z "$backup" ] || rm -f "$backup" ;;
  *)
    if [ -n "$backup" ]; then
      mv -f "$backup" "$HOOKS_FILE"
    else
      rm -f "$HOOKS_FILE"
    fi
    echo "khef Codex hooks: install REVERTED — live verification returned $status." >&2
    exit 3
    ;;
esac

echo "khef Codex hooks: wrote $HOOKS_FILE"
echo
report_status "$status"
rc=$?
if [ "$NONFATAL_UNTRUSTED" -eq 1 ] && [ "$rc" -eq 1 ]; then
  exit 0
fi
exit "$rc"
