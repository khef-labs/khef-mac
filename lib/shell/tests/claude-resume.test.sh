#!/usr/bin/env bash
# Hermetic coverage for the Claude recent-session picker.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CLAUDE_SHELL="$SCRIPT_DIR/../claude.sh"
PASS=0
FAIL=0

ok()  { PASS=$((PASS+1)); printf '  \033[32mok\033[0m   %s\n' "$1"; }
bad() { FAIL=$((FAIL+1)); printf '  \033[31mFAIL\033[0m %s\n     %s\n' "$1" "${2:-}"; }

d=$(mktemp -d)
trap 'rm -rf "$d"' EXIT

school="$d/home/projects/school"
encoded=$(printf '%s' "$school" | sed 's|/|-|g')
sessions="$d/home/.claude/projects/$encoded"
mkdir -p "$school" "$sessions" "$d/bin"

printf '{}\n' > "$sessions/sid-twila.jsonl"
printf '{}\n' > "$sessions/sid-unnamed.jsonl"
printf '{}\n' > "$sessions/agent-subtask.jsonl"
printf '{"type":"assistant","effort":"low","message":{"model":"claude-old"}}\n{"type":"assistant","perTurnEffort":"medium","message":{"model":"claude-opus-5-5"}}\n' >> "$sessions/sid-twila.jsonl"
touch -t 202609261639 "$sessions/sid-twila.jsonl"
touch -t 202609261200 "$sessions/sid-unnamed.jsonl"
touch -t 202609261700 "$sessions/agent-subtask.jsonl"

cat > "$d/bin/curl" <<'EOF'
#!/usr/bin/env bash
url=""
for arg in "$@"; do url="$arg"; done
printf '%s\n' "$url" >> "$CURL_CALLS"
[ "${API_DOWN:-0}" = "1" ] && exit 7
case "$url" in
  */api/active-sessions*) printf '%s\n' "$ACTIVE_RESPONSE" ;;
  */api/sessions*) printf '{"sessions":[{"id":"sid-twila","nickname":"twila"},{"id":"sid-unnamed","nickname":null}]}\n' ;;
  *) exit 22 ;;
esac
EOF
chmod +x "$d/bin/curl"

cat > "$d/bin/claude" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" > "$d/claude-call"
EOF
chmod +x "$d/bin/claude"

run_picker() {
  local choice="$1"
  local target="${2:-}"
  (
    export HOME="$d/home"
    export KHEF_API="http://api.test"
    export CURL_CALLS="$d/curl-calls"
    export PYTHON_CALLS="$d/python-calls"
    export API_DOWN="${API_DOWN:-0}"
    export ACTIVE_RESPONSE="${ACTIVE_RESPONSE:-}"
    export PATH="$d/bin:$PATH"
    cd "$school"
    # shellcheck disable=SC1090
    source "$CLAUDE_SHELL"
    python3() { printf 'python\n' >> "$PYTHON_CALLS"; command python3 "$@"; }
    clauderesume "$target" <<< "$choice"
  )
}

echo "Claude recent-session picker"

output=$(run_picker q)
[[ "$(wc -l < "$d/python-calls" | tr -d ' ')" == "1" ]] && ok "uses one Python process for discovery and all model reads" || bad "uses one Python process for discovery and all model reads" "$(<"$d/python-calls")"
[[ "$output" == *"claude-opus-5-5 medium"* ]] && ok "shows latest Claude model and effort" || bad "shows latest Claude model and effort" "$output"

[[ "$output" == *"twila"* && "$output" == *"sid-unnamed"* ]] \
  && ok "enriches locally discovered sessions with API nicknames" \
  || bad "enriches locally discovered sessions with API nicknames" "$output"
[[ "$output" != *"agent-subtask"* ]] \
  && ok "excludes Task-tool subagent transcripts" \
  || bad "excludes Task-tool subagent transcripts" "$output"
if grep -q 'sessions?project=' "$d/curl-calls"; then
  bad "does not use the API project filter" "$(cat "$d/curl-calls")"
else
  ok "does not use the API project filter"
fi
if grep -q 'includeHidden=true' "$d/curl-calls"; then
  ok "enriches sessions from hidden projects"
else
  bad "enriches sessions from hidden projects" "$(cat "$d/curl-calls")"
fi

rm -f "$d/claude-call"
run_picker 1 > "$d/selection-output"
[[ "$(cat "$d/claude-call" 2>/dev/null)" == "--resume sid-twila" ]] \
  && ok "resumes the selected locally discovered session" \
  || bad "resumes the selected locally discovered session" "$(cat "$d/selection-output")"

ACTIVE_RESPONSE='{"sessions":[{"id":"sid-twila","nickname":"twila","pid":1234,"status":"active","assistant":{"handle":"claude-code"}}]}'
rm -f "$d/claude-call"
if run_picker 1 twila > "$d/active-output" 2>&1; then
    bad "warns before resuming an active nickname" "$(<"$d/active-output")"
elif [[ "$(<"$d/active-output")" == *"Warning: Claude session sid-twila (twila) is already active (PID 1234)."* && ! -f "$d/claude-call" ]]; then
    ok "warns before resuming an active nickname"
else
    bad "warns before resuming an active nickname" "$(<"$d/active-output")"
fi
if run_picker 1 > "$d/active-picker-output" 2>&1; then
    bad "warns before resuming an active picker selection" "$(<"$d/active-picker-output")"
elif [[ "$(<"$d/active-picker-output")" == *"Warning: Claude session sid-twila"* && ! -f "$d/claude-call" ]]; then
    ok "warns before resuming an active picker selection"
else
    bad "warns before resuming an active picker selection" "$(<"$d/active-picker-output")"
fi
unset ACTIVE_RESPONSE

offline=$(API_DOWN=1 run_picker q)
[[ "$offline" == *"claude-opus-5-5 medium"* ]] && ok "shows local Claude settings without API" || bad "shows local Claude settings without API" "$offline"

[[ "$offline" == *"API unavailable"* && "$offline" == *"--"* && "$offline" == *"sid-twila"* ]] \
  && ok "keeps the local picker usable while the API is unavailable" \
  || bad "keeps the local picker usable while the API is unavailable" "$offline"

echo
echo "$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
