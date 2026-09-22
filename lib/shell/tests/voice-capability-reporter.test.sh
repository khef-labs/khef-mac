#!/usr/bin/env bash
# Hermetic tests for voice-capability-reporter.sh.
#
# No network, no real Codex, no khef API. `codex`, `curl` and `$HOME` are all
# replaced with fakes on PATH, so every case is deterministic and the suite can
# run anywhere.
#
# These exist because the reporter shipped with four bugs that 22 green API
# tests could not see — two of them fatal, and one (the Codex branch) inert in
# a way that looked like success. The API suite tests the capability CONTRACT;
# this tests whether anything ever renews it.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPORTER="$SCRIPT_DIR/../voice-capability-reporter.sh"

PASS=0
FAIL=0

ok()   { PASS=$((PASS+1)); printf '  \033[32mok\033[0m   %s\n' "$1"; }
bad()  { FAIL=$((FAIL+1)); printf '  \033[31mFAIL\033[0m %s\n     %s\n' "$1" "${2:-}"; }

# ── Fixtures ─────────────────────────────────────────────────────────────

# A sandbox with fake `codex` and `curl` on PATH, and a fake $HOME whose
# .claude/settings.json we control.
new_sandbox() {
  local dir; dir=$(mktemp -d)
  mkdir -p "$dir/bin" "$dir/home/.claude"
  echo "$dir"
}

# Records every curl invocation's body to $dir/curl-calls, so "did it renew?"
# is a file-length question rather than a network assertion.
install_fake_curl() {
  local dir="$1" exit_code="${2:-0}"
  cat > "$dir/bin/curl" <<EOF
#!/usr/bin/env bash
body=""
while [ \$# -gt 0 ]; do
  case "\$1" in
    -d) body="\$2"; shift 2 ;;
    *) shift ;;
  esac
done
printf '%s\n' "\$body" >> "$dir/curl-calls"
exit $exit_code
EOF
  chmod +x "$dir/bin/curl"
}

# Fake `codex app-server` emitting a canned hooks/list response.
install_fake_codex() {
  local dir="$1" response="$2"
  cat > "$dir/bin/codex" <<EOF
#!/usr/bin/env bash
cat > /dev/null   # drain stdin like the real server
printf '%s\n' '$response'
EOF
  chmod +x "$dir/bin/codex"
}

claude_settings() {
  local dir="$1" arm="$2" complete="$3"
  python3 -c '
import json, sys
d = {"hooks": {}}
if sys.argv[2] == "yes":
    d["hooks"]["UserPromptSubmit"] = [{"hooks": [{"type": "command",
        "command": "curl -X POST http://x/api/voice/exchanges/arm"}]}]
if sys.argv[3] == "yes":
    d["hooks"]["Stop"] = [{"hooks": [{"type": "command",
        "command": "curl -X POST http://x/api/voice/exchanges/complete"}]}]
with open(sys.argv[1], "w") as fh:
    json.dump(d, fh)
' "$dir/home/.claude/settings.json" "$arm" "$complete"
}

# Runs ONE cycle against a sandbox and echoes the renewal count.
run_cycle() {
  local dir="$1" assistant="$2"
  rm -f "$dir/curl-calls"
  (
    export PATH="$dir/bin:$PATH"
    export HOME="$dir/home"
    export KHEF_VOICE_REPORTER_LIB=1
    # shellcheck disable=SC1090
    source "$REPORTER" "sid-1" "/tmp/session.jsonl" "$assistant" "$$" "http://api.test" 2>/dev/null
    cycle >/dev/null 2>&1
    printf '%s' "$LAST_REASON" > "$dir/reason"
  )
  if [ -f "$dir/curl-calls" ]; then wc -l < "$dir/curl-calls" | tr -d ' '; else echo 0; fi
}

reason_of() { cat "$1/reason" 2>/dev/null || echo "?"; }

# ── Claude readiness ─────────────────────────────────────────────────────

echo "Claude readiness"

d=$(new_sandbox); install_fake_curl "$d"
claude_settings "$d" yes yes
n=$(run_cycle "$d" claude-code)
[ "$n" = "1" ] && ok "both hooks present -> one renewal" \
  || bad "both hooks present -> one renewal" "renewals=$n reason=$(reason_of "$d")"
rm -rf "$d"

d=$(new_sandbox); install_fake_curl "$d"
claude_settings "$d" yes no
n=$(run_cycle "$d" claude-code)
[ "$n" = "0" ] && ok "arm without complete -> no renewal (partial-hooks)" \
  || bad "arm without complete -> no renewal" "renewals=$n reason=$(reason_of "$d")"
[ "$(reason_of "$d")" = "partial-hooks" ] && ok "  diagnostic says partial-hooks" \
  || bad "  diagnostic says partial-hooks" "got $(reason_of "$d")"
rm -rf "$d"

d=$(new_sandbox); install_fake_curl "$d"
claude_settings "$d" no no
n=$(run_cycle "$d" claude-code)
[ "$n" = "0" ] && ok "no voice hooks -> no renewal" \
  || bad "no voice hooks -> no renewal" "renewals=$n"
rm -rf "$d"

d=$(new_sandbox); install_fake_curl "$d"
echo 'not json{{{' > "$d/home/.claude/settings.json"
n=$(run_cycle "$d" claude-code)
[ "$n" = "0" ] && ok "malformed settings -> no renewal" \
  || bad "malformed settings -> no renewal" "renewals=$n"
[ "$(reason_of "$d")" = "malformed-config" ] && ok "  diagnostic says malformed-config" \
  || bad "  diagnostic says malformed-config" "got $(reason_of "$d")"
rm -rf "$d"

# ── Codex readiness ──────────────────────────────────────────────────────
#
# Each case feeds a canned hooks/list result. These are the cases the original
# implementation could not distinguish, because its parser never received the
# response at all.

echo
echo "Codex readiness"

codex_hooks_json() {
  local arm_trust="$1" stop_trust="$2"
  printf '{"id":1,"result":{"data":[{"cwd":"/x","hooks":[{"eventName":"userPromptSubmit","command":"curl /api/voice/exchanges/arm","trustStatus":"%s"},{"eventName":"stop","command":"curl /api/voice/exchanges/complete","trustStatus":"%s"}],"warnings":[],"errors":[]}]}}' "$arm_trust" "$stop_trust"
}

d=$(new_sandbox); install_fake_curl "$d"
install_fake_codex "$d" "$(codex_hooks_json trusted trusted)"
n=$(run_cycle "$d" codex-cli)
[ "$n" = "1" ] && ok "both hooks trusted -> one renewal" \
  || bad "both hooks trusted -> one renewal" "renewals=$n reason=$(reason_of "$d")"
rm -rf "$d"

d=$(new_sandbox); install_fake_curl "$d"
install_fake_codex "$d" "$(codex_hooks_json untrusted trusted)"
n=$(run_cycle "$d" codex-cli)
[ "$n" = "0" ] && ok "one hook untrusted -> no renewal" \
  || bad "one hook untrusted -> no renewal" "renewals=$n reason=$(reason_of "$d")"
[ "$(reason_of "$d")" = "untrusted" ] && ok "  diagnostic says untrusted" \
  || bad "  diagnostic says untrusted" "got $(reason_of "$d")"
rm -rf "$d"

d=$(new_sandbox); install_fake_curl "$d"
install_fake_codex "$d" '{"id":1,"result":{"data":[{"cwd":"/x","hooks":[],"warnings":[],"errors":[]}]}}'
n=$(run_cycle "$d" codex-cli)
[ "$n" = "0" ] && ok "no hooks discovered -> no renewal" \
  || bad "no hooks discovered -> no renewal" "renewals=$n"
rm -rf "$d"

d=$(new_sandbox); install_fake_curl "$d"
install_fake_codex "$d" '{"id":1,"result":{"data":[{"cwd":"/x","hooks":[],"warnings":[],"errors":[{"message":"bad","path":"/x"}]}]}}'
n=$(run_cycle "$d" codex-cli)
[ "$n" = "0" ] && ok "parser reports errors -> no renewal" \
  || bad "parser reports errors -> no renewal" "renewals=$n"
[ "$(reason_of "$d")" = "malformed-config" ] && ok "  diagnostic says malformed-config" \
  || bad "  diagnostic says malformed-config" "got $(reason_of "$d")"
rm -rf "$d"

# The bug that made this branch inert: no parser reachable at all. The old
# implementation used `codex app-server proxy`, which needs a daemon codeks
# never starts, AND fed its response to a heredoc that consumed stdin instead.
d=$(new_sandbox); install_fake_curl "$d"
cat > "$d/bin/codex" <<'EOF'
#!/usr/bin/env bash
cat > /dev/null
exit 1
EOF
chmod +x "$d/bin/codex"
n=$(run_cycle "$d" codex-cli)
[ "$n" = "0" ] && ok "no parser reachable -> no renewal" \
  || bad "no parser reachable -> no renewal" "renewals=$n"
[ "$(reason_of "$d")" = "no-parser" ] && ok "  diagnostic says no-parser" \
  || bad "  diagnostic says no-parser" "got $(reason_of "$d")"
rm -rf "$d"

# Proves the response is actually CONSUMED. If the parser reads the wrong
# stream (the heredoc bug), a well-formed trusted response yields no renewal.
d=$(new_sandbox); install_fake_curl "$d"
install_fake_codex "$d" "$(codex_hooks_json trusted trusted)"
n=$(run_cycle "$d" codex-cli)
[ "$n" = "1" ] && ok "RPC stdout is consumed, not discarded" \
  || bad "RPC stdout is consumed, not discarded" "renewals=$n reason=$(reason_of "$d")"
rm -rf "$d"

# ── Transport ────────────────────────────────────────────────────────────

echo
echo "Transport"

# API failure must not renew — fail-open for the turn, but not a lease renewal.
d=$(new_sandbox); install_fake_curl "$d" 22
claude_settings "$d" yes yes
rm -f "$d/curl-calls"
(
  export PATH="$d/bin:$PATH" HOME="$d/home" KHEF_VOICE_REPORTER_LIB=1
  # shellcheck disable=SC1090
  source "$REPORTER" "sid-1" "/tmp/s.jsonl" claude-code "$$" "http://api.test" 2>/dev/null
  cycle; echo "$?" > "$d/cycle-rc"
)
[ "$(cat "$d/cycle-rc")" != "0" ] && ok "API failure reports a failed cycle" \
  || bad "API failure reports a failed cycle" "rc=$(cat "$d/cycle-rc")"
rm -rf "$d"

# A path containing a quote must not produce broken JSON. printf-interpolation
# did; jq does not.
d=$(new_sandbox); install_fake_curl "$d"
claude_settings "$d" yes yes
rm -f "$d/curl-calls"
(
  export PATH="$d/bin:$PATH" HOME="$d/home" KHEF_VOICE_REPORTER_LIB=1
  # shellcheck disable=SC1090
  source "$REPORTER" "sid-1" '/tmp/we"ird\path.jsonl' claude-code "$$" "http://api.test" 2>/dev/null
  cycle >/dev/null 2>&1
)
if [ -f "$d/curl-calls" ] && python3 -c 'import json,sys; json.loads(open(sys.argv[1]).read().strip())' "$d/curl-calls" 2>/dev/null; then
  ok "quote in file_path still yields valid JSON"
else
  bad "quote in file_path still yields valid JSON" "$(cat "$d/curl-calls" 2>/dev/null)"
fi
rm -rf "$d"

# ── Dormancy must be free ────────────────────────────────────────────────

echo
echo "Dormancy"

# The regression this guards: the loop used to run regardless of readiness, so
# an ordinary Codex session with no Khef hooks spawned a fresh app-server probe
# every 30s forever while renewing nothing.
d=$(new_sandbox); install_fake_curl "$d"
claude_settings "$d" no no
(
  export PATH="$d/bin:$PATH" HOME="$d/home" KHEF_VOICE_REPORT_S=1
  export KHEF_VOICE_STATUS_FILE="$d/status"
  timeout 6 "$REPORTER" sid-1 /tmp/s.jsonl claude-code "$$" http://api.test >/dev/null 2>&1
  echo "$?" > "$d/exit-rc"
)
# timeout would return 124 had it kept looping.
[ "$(cat "$d/exit-rc")" = "0" ] && ok "not ready -> exits instead of looping" \
  || bad "not ready -> exits instead of looping" "rc=$(cat "$d/exit-rc") (124 = still looping)"
[ "$(cat "$d/status" 2>/dev/null)" = "no-hooks" ] && ok "  writes its diagnostic for tooling" \
  || bad "  writes its diagnostic for tooling" "got $(cat "$d/status" 2>/dev/null)"
rm -rf "$d"

# ── Owner PID ────────────────────────────────────────────────────────────

echo
echo "Owner PID"

# The explicitly passed owner must be what kill -0 watches. With $PPID the
# reporter watched whichever shell happened to spawn it — on the Codex
# discovery path that is a subshell which exits immediately, killing the
# reporter on its first tick.
d=$(new_sandbox); install_fake_curl "$d"
claude_settings "$d" yes yes
# A real, short-lived process to own the reporter.
sleep 30 & owner=$!
(
  export PATH="$d/bin:$PATH" HOME="$d/home" KHEF_VOICE_REPORT_S=1
  timeout 8 "$REPORTER" sid-1 /tmp/s.jsonl claude-code "$owner" http://api.test >/dev/null 2>&1
  echo "$?" > "$d/exit-rc"
) &
reporter_shell=$!
sleep 3
kill "$owner" 2>/dev/null          # owner dies; reporter must notice and exit
wait "$reporter_shell" 2>/dev/null
# 0 = exited on owner death. 124 = ignored the owner and ran to timeout.
[ "$(cat "$d/exit-rc")" = "0" ] && ok "exits when the PASSED owner dies" \
  || bad "exits when the PASSED owner dies" "rc=$(cat "$d/exit-rc") (124 = wrong PID watched)"
rm -rf "$d"

# ── codeks wiring ────────────────────────────────────────────────────────
#
# Source-level assertions. Running codeks end-to-end would need a real Codex
# session, so these pin the two call-site bugs that no runtime test caught.

echo
echo "codeks wiring"

CODEKS="$SCRIPT_DIR/../codeks.sh"

if grep -qE '"\$reporter".*codex-cli "\$\$" "\$API"' "$CODEKS"; then
  ok "passes top-level \$\$ and resolved \$API, not PPID/KHEF_API"
else
  bad "passes top-level \$\$ and resolved \$API, not PPID/KHEF_API" \
      "$(grep -nE '\$reporter"' "$CODEKS" | head -2)"
fi

if grep -q 'KHEF_VOICE_REPORTER_PID=' "$CODEKS" \
   && grep -qE 'kill "\$\{?voice_reporter_pid' "$CODEKS"; then
  ok "records the reporter PID and cleanup kills it"
else
  bad "records the reporter PID and cleanup kills it" \
      "$(grep -nE 'voice_reporter_pid' "$CODEKS" | head -3)"
fi

if grep -q 'register_session_with_retry' "$CODEKS" \
   && grep -qE 'register_session_with_retry "\$resume_file" &' "$CODEKS" \
   && grep -q 'registration will retry in the background' "$CODEKS"; then
  ok "retries resumed-session registration when the API starts late"
else
  bad "retries resumed-session registration when the API starts late" \
      "$(grep -nE 'register_session_with_retry|registration will retry' "$CODEKS" | head -4)"
fi

# ── Summary ──────────────────────────────────────────────────────────────

echo
printf 'passed %d, failed %d\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
