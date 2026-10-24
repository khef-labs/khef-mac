#!/usr/bin/env bash
# Hermetic tests for install-voice-hooks.sh.
#
# `codex` is faked on PATH, so the installer's parser verification is driven by
# canned hooks/list responses and the suite needs no real Codex, no network, and
# no user config.
#
# Two of these guard bugs the manual probes did not catch until review:
# uninstall deleting a file it did not own, and --api being interpolated into a
# generated shell command without validation.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALLER="$SCRIPT_DIR/../install-voice-hooks.sh"

PASS=0
FAIL=0
ok()  { PASS=$((PASS+1)); printf '  \033[32mok\033[0m   %s\n' "$1"; }
bad() { FAIL=$((FAIL+1)); printf '  \033[31mFAIL\033[0m %s\n     %s\n' "$1" "${2:-}"; }

new_home() { mktemp -d; }

# Fake `codex app-server` that reports whatever hooks the sandbox's hooks.json
# actually declares, with a controllable trust status. This keeps the fake
# honest: it derives its answer from the file the installer wrote.
install_fake_codex() {
  local dir="$1" trust="${2:-trusted}" mode="${3:-normal}"
  cat > "$dir/bin/codex" <<EOF
#!/usr/bin/env bash
cat > /dev/null
case "$mode" in
  dead)  exit 1 ;;                      # no parser reachable
  error) printf '%s\n' '{"id":1,"result":{"data":[{"cwd":"/x","hooks":[],"warnings":[],"errors":[{"message":"bad","path":"$dir/hooks.json"}]}]}}'; exit 0 ;;
esac
python3 - "$dir/hooks.json" "$trust" <<'PY'
import json, os, sys
path, trust = sys.argv[1], sys.argv[2]
hooks = []
try:
    with open(path) as fh:
        doc = json.load(fh)
    # Only a valid {description, hooks} document contributes hooks, mirroring
    # the real schema: an extra root key makes the whole file load as nothing.
    if isinstance(doc, dict) and set(doc.keys()) <= {"description", "hooks"}:
        for ev, groups in (doc.get("hooks") or {}).items():
            for g in groups:
                for h in g.get("hooks", []):
                    hooks.append({
                        # Real Codex reports the event in snake_case inside the
                        # key (user_prompt_submit), while eventName is camelCase.
                        "key": "%s:%s:0:0" % (
                            os.path.realpath(path),
                            "".join("_" + c.lower() if c.isupper() else c for c in ev).lstrip("_"),
                        ),
                        "eventName": ev[0].lower() + ev[1:],
                        "command": h.get("command", ""),
                        "matcher": g.get("matcher", ""),
                        "sourcePath": os.path.realpath(path),
                        "enabled": True,
                        "currentHash": "sha256:deadbeef",
                        "trustStatus": trust,
                    })
except Exception:
    pass
print(json.dumps({"id": 1, "result": {"data": [{"cwd": "/x", "hooks": hooks,
                                                "warnings": [], "errors": []}]}}))
PY
EOF
  chmod +x "$dir/bin/codex"
}

user_config() {
  cat > "$1/config.toml" <<'TOML'
model = "gpt-6-astra"

[[hooks.PostToolUse]]
matcher = "Bash"
[[hooks.PostToolUse.hooks]]
type = "command"
command = "/tmp/users-own-hook.sh"
TOML
}

run_installer() {
  local home="$1"; shift
  ( export PATH="$home/bin:$PATH"; "$INSTALLER" --codex-home "$home" "$@" 2>&1 )
}

# ── Install ──────────────────────────────────────────────────────────────

echo "Install"

h=$(new_home); mkdir -p "$h/bin"; install_fake_codex "$h" trusted
out=$(run_installer "$h"); rc=$?
[ -f "$h/hooks.json" ] && ok "fresh install writes hooks.json" \
  || bad "fresh install writes hooks.json" "$out"
[ "$rc" = "0" ] && ok "  trusted install reports ready (rc=0)" \
  || bad "  trusted install reports ready (rc=0)" "rc=$rc / $out"
rm -rf "$h"

# The reason this file exists rather than a [hooks] table in config.toml.
h=$(new_home); mkdir -p "$h/bin"; install_fake_codex "$h" trusted
user_config "$h"; before=$(md5 -q "$h/config.toml")
run_installer "$h" >/dev/null
[ "$before" = "$(md5 -q "$h/config.toml")" ] && ok "user config.toml stays byte-identical" \
  || bad "user config.toml stays byte-identical" "hash changed"
rm -rf "$h"

# The root schema accepts only {description, hooks}; an extra key silently
# voids the whole document. The generated file must stay within it.
h=$(new_home); mkdir -p "$h/bin"; install_fake_codex "$h" trusted
run_installer "$h" >/dev/null
keys=$(python3 -c 'import json,sys; print(",".join(sorted(json.load(open(sys.argv[1])).keys())))' "$h/hooks.json")
[ "$keys" = "description,hooks" ] && ok "generated file uses only schema-legal root keys" \
  || bad "generated file uses only schema-legal root keys" "got: $keys"
rm -rf "$h"

# ── Ownership ────────────────────────────────────────────────────────────

echo
echo "Ownership"

h=$(new_home); mkdir -p "$h/bin"; install_fake_codex "$h" trusted
echo '{"description":"MY OWN HOOKS","hooks":{}}' > "$h/hooks.json"
before=$(md5 -q "$h/hooks.json")
out=$(run_installer "$h"); rc=$?
[ "$before" = "$(md5 -q "$h/hooks.json")" ] && ok "install refuses to clobber a foreign hooks.json" \
  || bad "install refuses to clobber a foreign hooks.json" "file was overwritten"
[ "$rc" = "3" ] && ok "  and exits 3" || bad "  and exits 3" "rc=$rc"
rm -rf "$h"

# The blocker: uninstall used to rm -f unconditionally.
h=$(new_home); mkdir -p "$h/bin"; install_fake_codex "$h" trusted
echo '{"description":"MY OWN HOOKS","hooks":{}}' > "$h/hooks.json"
before=$(md5 -q "$h/hooks.json")
out=$(run_installer "$h" --uninstall); rc=$?
[ -f "$h/hooks.json" ] && [ "$before" = "$(md5 -q "$h/hooks.json")" ] \
  && ok "uninstall refuses to delete a foreign hooks.json" \
  || bad "uninstall refuses to delete a foreign hooks.json" "FILE WAS DELETED"
[ "$rc" = "3" ] && ok "  and exits 3" || bad "  and exits 3" "rc=$rc"
rm -rf "$h"

# Malformed is not provably ours, so it must also be refused.
h=$(new_home); mkdir -p "$h/bin"; install_fake_codex "$h" trusted
printf 'not json{{{' > "$h/hooks.json"
before=$(md5 -q "$h/hooks.json")
run_installer "$h" --uninstall >/dev/null 2>&1
[ "$before" = "$(md5 -q "$h/hooks.json" 2>/dev/null)" ] \
  && ok "uninstall refuses a malformed hooks.json" \
  || bad "uninstall refuses a malformed hooks.json" "file changed or deleted"
rm -rf "$h"

# Ownership must come from parsed description, not a grep anywhere in the file.
h=$(new_home); mkdir -p "$h/bin"; install_fake_codex "$h" trusted
python3 -c '
import json, sys
json.dump({"description": "someone else entirely",
           "hooks": {"Stop": [{"hooks": [{"type": "command",
               "command": "echo Khef voice reply hooks (managed by khef)"}]}]}},
          open(sys.argv[1], "w"))
' "$h/hooks.json"
before=$(md5 -q "$h/hooks.json")
run_installer "$h" --uninstall >/dev/null 2>&1
[ "$before" = "$(md5 -q "$h/hooks.json" 2>/dev/null)" ] \
  && ok "marker inside a command does not confer ownership" \
  || bad "marker inside a command does not confer ownership" "grep-based ownership deleted it"
rm -rf "$h"

h=$(new_home); mkdir -p "$h/bin"; install_fake_codex "$h" trusted
user_config "$h"; run_installer "$h" >/dev/null
cfg_before=$(md5 -q "$h/config.toml")
run_installer "$h" --uninstall >/dev/null
[ ! -f "$h/hooks.json" ] && ok "uninstall removes the managed file" \
  || bad "uninstall removes the managed file" "still present"
[ "$cfg_before" = "$(md5 -q "$h/config.toml")" ] && ok "  and leaves config.toml untouched" \
  || bad "  and leaves config.toml untouched" "config changed"
rm -rf "$h"

# ── Injection ────────────────────────────────────────────────────────────

echo
echo "API validation"

for hostile in 'http://x"; touch /tmp/khef-pwned; #' 'http://x$(touch /tmp/khef-pwned)' 'http://x`touch /tmp/khef-pwned`' 'not-a-url' 'file:///etc/passwd'; do
  h=$(new_home); mkdir -p "$h/bin"; install_fake_codex "$h" trusted
  rm -f /tmp/khef-pwned
  out=$(run_installer "$h" --api "$hostile"); rc=$?
  if [ "$rc" = "3" ] && [ ! -f "$h/hooks.json" ] && [ ! -f /tmp/khef-pwned ]; then
    ok "rejects hostile --api: ${hostile:0:28}"
  else
    bad "rejects hostile --api: ${hostile:0:28}" "rc=$rc pwned=$([ -f /tmp/khef-pwned ] && echo yes || echo no)"
  fi
  rm -rf "$h"
done

h=$(new_home); mkdir -p "$h/bin"; install_fake_codex "$h" trusted
run_installer "$h" --api "http://localhost:3201" >/dev/null 2>&1
[ -f "$h/hooks.json" ] && ok "accepts a normal http URL" || bad "accepts a normal http URL" "refused"
rm -rf "$h"

# ── Diagnostics ──────────────────────────────────────────────────────────

echo
echo "Diagnostics"

h=$(new_home); mkdir -p "$h/bin"; install_fake_codex "$h" untrusted
out=$(run_installer "$h"); rc=$?
[ "$rc" = "1" ] && ok "untrusted reports rc=1" || bad "untrusted reports rc=1" "rc=$rc"
printf '%s' "$out" | grep -q "NOT TRUSTED" && ok "  says NOT TRUSTED" \
  || bad "  says NOT TRUSTED" "$out"
printf '%s' "$out" | grep -q "session_start:0:0" && ok "  surfaces the full key" \
  || bad "  surfaces the full key" "$(printf '%s' "$out" | grep -i key)"
printf '%s' "$out" | grep -q "sha256:deadbeef" && ok "  surfaces the hash" \
  || bad "  surfaces the hash" "$(printf '%s' "$out" | grep -i hash)"
rm -rf "$h"

h=$(new_home); mkdir -p "$h/bin"; install_fake_codex "$h" untrusted
out=$(run_installer "$h" --nonfatal-untrusted); rc=$?
[ "$rc" = "0" ] && ok "nonfatal mode lets setup/refresh continue while trust is pending" \
  || bad "nonfatal mode lets setup/refresh continue while trust is pending" "rc=$rc / $out"
rm -rf "$h"

# The generated document must carry both identity mechanisms in addition to
# the original Voice handlers.
h=$(new_home); mkdir -p "$h/bin"; install_fake_codex "$h" trusted
run_installer "$h" >/dev/null
shape=$(python3 - "$h/hooks.json" <<'PY'
import json, sys
doc = json.load(open(sys.argv[1]))
hooks = doc["hooks"]
matcher = hooks["PreToolUse"][0].get("matcher", "")
identity = hooks["PreToolUse"][0]["hooks"][0]["command"]
start = hooks["SessionStart"][0]["hooks"][0]["command"]
compact = hooks["SessionStart"][1]["hooks"][0]["command"]
precompact = hooks["PreCompact"][0]["hooks"][0]["command"]
prompt = hooks["UserPromptSubmit"][0]["hooks"][0]["command"]
ok = (
    set(hooks) == {"PreCompact", "SessionStart", "UserPromptSubmit", "PreToolUse", "Stop"}
    and matcher.startswith("^mcp__khef__")
    and "get_nickname" in matcher
    and "mcp__khef__send_live_message" not in matcher
    and "send_live_message" in matcher
    and "caller_session_id" in identity
    and "expected_session_id" in start
    and "codex_exec" in start
    and hooks["SessionStart"][1]["matcher"] == "^compact$"
    and "codex-compaction-hook.py" in compact
    and "codex-compaction-hook.py" in precompact
    and "/api/voice/exchanges/arm" in prompt
    and "/api/active-sessions/register-codex" in prompt
)
print("ok" if ok else "bad")
PY
)
[ "$shape" = "ok" ] && ok "generated hooks include registration and MCP caller injection" \
  || bad "generated hooks include registration and MCP caller injection" "shape=$shape"

compact_cmd=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["hooks"]["SessionStart"][1]["hooks"][0]["command"])' "$h/hooks.json")
precompact_cmd=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["hooks"]["PreCompact"][0]["hooks"][0]["command"])' "$h/hooks.json")
transcript="$h/rollout.jsonl"
printf '%s\n' '{"type":"session_meta","payload":{"originator":"codex_cli"}}' > "$transcript"
prior_at=$(date -u '+%Y-%m-%dT%H:%M:%SZ')
jq -cn --arg event "$prior_at" '{type:"compacted",timestamp:$event,payload:{message:""}}' >> "$transcript"
jq -cn --arg path "$transcript" '{session_id:"compact-session",transcript_path:$path}' | KHEF_COMPACT_HOOK_STATE_DIR="$h/state" bash -c "$precompact_cmd"
early_out=$(jq -cn --arg path "$transcript" '{session_id:"compact-session",source:"compact",transcript_path:$path}' | KHEF_COMPACT_HOOK_STATE_DIR="$h/state" bash -c "$compact_cmd")
[ -z "$early_out" ] && ok "compact hook does not attribute a recent prior event" || bad "compact hook does not attribute a recent prior event" "$early_out"
jq -cn --arg path "$transcript" '{session_id:"compact-session",transcript_path:$path}' | KHEF_COMPACT_HOOK_STATE_DIR="$h/state" bash -c "$precompact_cmd"
event_at=$(date -u '+%Y-%m-%dT%H:%M:%SZ')
jq -cn --arg event "$event_at" '{type:"compacted",timestamp:$event,payload:{message:""}}' >> "$transcript"
compact_out=$(jq -cn --arg path "$transcript" '{session_id:"compact-session",source:"compact",transcript_path:$path}' | KHEF_COMPACT_HOOK_STATE_DIR="$h/state" bash -c "$compact_cmd")
[ "$(printf '%s' "$compact_out" | jq -r '.hookSpecificOutput.additionalContext' | grep -c 'compact-session')" = "1" ] \
  && printf '%s' "$compact_out" | jq -r '.hookSpecificOutput.additionalContext' | grep -q "$event_at" \
  && ok "compact hook tells the resumed model to save its readable account" \
  || bad "compact hook tells the resumed model to save its readable account" "$compact_out"
stale_out=$(jq -cn --arg path "$transcript" '{session_id:"compact-session",source:"compact",transcript_path:$path}' | KHEF_COMPACT_HOOK_STATE_DIR="$h/state" bash -c "$compact_cmd")
[ -z "$stale_out" ] && ok "compact hook does not reuse a consumed event" || bad "compact hook does not reuse a consumed event" "$stale_out"

identity_cmd=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["hooks"]["PreToolUse"][0]["hooks"][0]["command"])' "$h/hooks.json")
identity_out=$(printf '%s' '{"session_id":"current-session","tool_input":{"caller_session_id":"stale-session","content":"keep me"}}' | bash -c "$identity_cmd")
identity_ok=$(printf '%s' "$identity_out" | jq -r '[.hookSpecificOutput.permissionDecision, .hookSpecificOutput.updatedInput.caller_session_id, .hookSpecificOutput.updatedInput.content] | join("|")')
[ "$identity_ok" = "allow|current-session|keep me" ] \
  && ok "identity hook preserves arguments and overwrites a stale caller UUID" \
  || bad "identity hook preserves arguments and overwrites a stale caller UUID" "$identity_out"

malformed_out=$(printf '%s' 'not-json' | bash -c "$identity_cmd"); malformed_rc=$?
[ "$malformed_rc" = "0" ] && [ -z "$malformed_out" ] \
  && ok "identity hook fails open on malformed input" \
  || bad "identity hook fails open on malformed input" "rc=$malformed_rc out=$malformed_out"
rm -rf "$h"

h=$(new_home); mkdir -p "$h/bin"; install_fake_codex "$h" trusted
out=$(run_installer "$h" --check); rc=$?
[ "$rc" = "2" ] && ok "check with nothing installed reports NOT INSTALLED (rc=2)" \
  || bad "check with nothing installed reports NOT INSTALLED (rc=2)" "rc=$rc / $out"
rm -rf "$h"

h=$(new_home); mkdir -p "$h/bin"; install_fake_codex "$h" trusted dead
out=$(run_installer "$h" --check); rc=$?
[ "$rc" = "3" ] && printf '%s' "$out" | grep -q "CANNOT VERIFY" \
  && ok "no parser reachable reports CANNOT VERIFY (rc=3)" \
  || bad "no parser reachable reports CANNOT VERIFY (rc=3)" "rc=$rc / $out"
rm -rf "$h"

# Parser rejection must roll back rather than leave broken hook config behind.
h=$(new_home); mkdir -p "$h/bin"; install_fake_codex "$h" trusted error
out=$(run_installer "$h"); rc=$?
[ ! -f "$h/hooks.json" ] && ok "parser rejection rolls the install back" \
  || bad "parser rejection rolls the install back" "file left behind"
[ "$rc" = "3" ] && ok "  and exits 3" || bad "  and exits 3" "rc=$rc"
rm -rf "$h"

# UPDATE rollback, which is strictly more dangerous than the fresh-install case
# above: a failed reinstall must not destroy a working previous install. The
# earlier version rm -f'd the result unconditionally, so upgrading over a good
# file and failing verification left the user with nothing.
h=$(new_home); mkdir -p "$h/bin"; install_fake_codex "$h" trusted error
printf '{"description":"Khef voice reply hooks (managed by khef) — prior good install","hooks":{}}' > "$h/hooks.json"
before=$(md5 -q "$h/hooks.json")
out=$(run_installer "$h"); rc=$?
if [ -f "$h/hooks.json" ] && [ "$before" = "$(md5 -q "$h/hooks.json")" ]; then
  ok "failed reinstall restores the prior managed file byte-for-byte"
else
  bad "failed reinstall restores the prior managed file byte-for-byte" \
      "$([ -f "$h/hooks.json" ] && echo 'contents changed' || echo 'FILE WAS DESTROYED')"
fi
[ "$rc" = "3" ] && ok "  and exits 3" || bad "  and exits 3" "rc=$rc"
[ -z "$(ls "$h"/*.backup.* 2>/dev/null)" ] && ok "  and leaves no stray backup" \
  || bad "  and leaves no stray backup" "$(ls "$h"/*.backup.* 2>/dev/null)"
rm -rf "$h"

# A successful install must clean up its own backup too.
h=$(new_home); mkdir -p "$h/bin"; install_fake_codex "$h" trusted
printf '{"description":"Khef voice reply hooks (managed by khef) — prior","hooks":{}}' > "$h/hooks.json"
run_installer "$h" >/dev/null 2>&1
[ -z "$(ls "$h"/*.backup.* 2>/dev/null)" ] && ok "successful reinstall leaves no stray backup" \
  || bad "successful reinstall leaves no stray backup" "$(ls "$h"/*.backup.* 2>/dev/null)"
rm -rf "$h"

# Every non-ready verification state must roll back — a newly written file that
# will not run is worse than what was there before. `untrusted` is the sole
# exception, since only the user's approval is missing.
h=$(new_home); mkdir -p "$h/bin"; install_fake_codex "$h" untrusted
printf '{"description":"Khef voice reply hooks (managed by khef) — prior","hooks":{}}' > "$h/hooks.json"
before=$(md5 -q "$h/hooks.json")
run_installer "$h" >/dev/null 2>&1
[ "$before" != "$(md5 -q "$h/hooks.json")" ] && ok "untrusted install PERSISTS (approval is the only gap)" \
  || bad "untrusted install PERSISTS (approval is the only gap)" "it was rolled back"
rm -rf "$h"

# An upgrade failure must restore the previous managed file byte-for-byte. The
# fresh-install case above cannot catch a rollback that simply deletes it.
h=$(new_home); mkdir -p "$h/bin"; install_fake_codex "$h" trusted
run_installer "$h" >/dev/null
before=$(md5 -q "$h/hooks.json")
install_fake_codex "$h" trusted error
out=$(run_installer "$h"); rc=$?
[ -f "$h/hooks.json" ] && [ "$before" = "$(md5 -q "$h/hooks.json")" ] \
  && ok "failed upgrade restores the previous managed file byte-identically" \
  || bad "failed upgrade restores the previous managed file byte-identically" "file changed or vanished"
[ "$rc" = "3" ] && ok "  and exits 3" || bad "  and exits 3" "rc=$rc / $out"
rm -rf "$h"

# Parser unavailability is also failed verification, not permission to leave a
# newly generated file that has never been proven loadable.
h=$(new_home); mkdir -p "$h/bin"; install_fake_codex "$h" trusted dead
out=$(run_installer "$h"); rc=$?
[ ! -f "$h/hooks.json" ] && ok "unverifiable fresh install leaves no hooks file" \
  || bad "unverifiable fresh install leaves no hooks file" "unverified file persisted"
[ "$rc" = "3" ] && ok "  and exits 3" || bad "  and exits 3" "rc=$rc / $out"
rm -rf "$h"

# ── Path canonicalisation ────────────────────────────────────────────────

echo
echo "Path handling"

# The parser reports resolved paths; on macOS /tmp is a symlink to /private/tmp.
# String equality against the unresolved path reported a correct install as
# missing.
h=$(mktemp -d /tmp/khef-sym-XXXXXX); mkdir -p "$h/bin"; install_fake_codex "$h" trusted
out=$(run_installer "$h"); rc=$?
[ "$rc" = "0" ] && ok "symlinked /tmp path still matches sourcePath" \
  || bad "symlinked /tmp path still matches sourcePath" "rc=$rc / $out"
rm -rf "$h"

echo
printf 'passed %d, failed %d\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
