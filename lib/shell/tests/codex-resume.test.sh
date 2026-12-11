#!/usr/bin/env bash
# Hermetic coverage for the Codex recent-session picker.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CODEX_SHELL="$SCRIPT_DIR/../codex.sh"
PASS=0
FAIL=0

ok()  { PASS=$((PASS+1)); printf '  \033[32mok\033[0m   %s\n' "$1"; }
bad() { FAIL=$((FAIL+1)); printf '  \033[31mFAIL\033[0m %s\n     %s\n' "$1" "${2:-}"; }

d=$(mktemp -d)
trap 'rm -rf "$d"' EXIT

school="$d/home/projects/school"
other="$d/home/projects/other"
sessions="$d/home/.codex/sessions/2026/09/26"
mkdir -p "$school" "$other" "$sessions" "$d/bin" "$d/khef/lib/shell"

printf '{"payload":{"cwd":"%s","id":"sid-zelda"}}\n' "$school" > "$sessions/zelda.jsonl"
printf '{"payload":{"cwd":"%s","id":"sid-pammy"}}\n' "$school" > "$sessions/pammy.jsonl"
printf '{"payload":{"cwd":"%s","id":"sid-other"}}\n' "$other" > "$sessions/other.jsonl"
printf '{"type":"turn_context","payload":{"model":"gpt-old","effort":"high"}}\n{"type":"turn_context","payload":{"model":"gpt-6.1-sol","effort":"medium"}}\n' >> "$sessions/zelda.jsonl"
touch -t 202609261144 "$sessions/zelda.jsonl"
touch -t 202609260938 "$sessions/pammy.jsonl"
touch -t 202609261200 "$sessions/other.jsonl"

cat > "$d/bin/curl" <<'EOF'
#!/usr/bin/env bash
url=""
for arg in "$@"; do url="$arg"; done
printf '%s\n' "$url" >> "$CURL_CALLS"
[ "${API_DOWN:-0}" = "1" ] && exit 7
case "$url" in
  */api/sessions*) printf '{"sessions":[{"id":"sid-zelda","nickname":"zelda"},{"id":"sid-pammy","nickname":"pammy"}]}\n' ;;
  *) exit 22 ;;
esac
EOF
chmod +x "$d/bin/curl"

cat > "$d/khef/lib/shell/codeks.sh" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" > "$d/codeks-call"
EOF
chmod +x "$d/khef/lib/shell/codeks.sh"

run_picker() {
  local choice="$1"
  local helper="${2:-codexresume}"
  (
    export HOME="$d/home"
    export KHEF_DIR="$d/khef"
    export KHEF_API="http://api.test"
    export CURL_CALLS="$d/curl-calls"
    export PYTHON_CALLS="$d/python-calls"
    export API_DOWN="${API_DOWN:-0}"
    export PATH="$d/bin:$PATH"
    cd "$school"
    # shellcheck disable=SC1090
    source "$CODEX_SHELL"
    python3() { printf 'python\n' >> "$PYTHON_CALLS"; command python3 "$@"; }
    if [[ "$helper" == codexresume ]]; then
      codexresume <<< "$choice"
    else
      "$helper" resume <<< "$choice"
    fi
  )
}

echo "Codex recent-session picker"

output=$(run_picker q)
[[ "$(wc -l < "$d/python-calls" | tr -d ' ')" == "1" ]] && ok "uses one Python process for discovery and all model reads" || bad "uses one Python process for discovery and all model reads" "$(<"$d/python-calls")"
[[ "$output" == *"gpt-6.1-sol medium"* ]] && ok "shows latest model and effort" || bad "shows latest model and effort" "$output"

[[ "$output" == *"zelda"* && "$output" == *"pammy"* ]] \
  && ok "enriches locally discovered sessions with API nicknames" \
  || bad "enriches locally discovered sessions with API nicknames" "$output"
[[ "$output" != *"sid-other"* ]] \
  && ok "excludes transcripts from a different cwd" \
  || bad "excludes transcripts from a different cwd" "$output"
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

rm -f "$d/codeks-call"
run_picker 1 > "$d/selection-output"
[[ "$(cat "$d/codeks-call" 2>/dev/null)" == "resume sid-zelda" ]] \
  && ok "resumes the selected locally discovered session" \
  || bad "resumes the selected locally discovered session" "$(cat "$d/selection-output")"

for helper in codeks500 codeks1m; do
  if [[ "$helper" == codeks500 ]]; then window=500000; limit=450000; else window=1000000; limit=900000; fi
  result=$(run_picker 1 "$helper")
  [[ "$result" == *zelda* && "$result" == *pammy* && "$(<"$d/codeks-call")" == "resume sid-zelda -c model_context_window=$window -c model_auto_compact_token_limit=$limit" ]] \
    && ok "$helper uses Khef picker and preserves context on selection" \
    || bad "$helper uses Khef picker and preserves context on selection" "$result"
  rm -f "$d/codeks-call"
  run_picker q "$helper" >/dev/null
  [[ ! -f "$d/codeks-call" ]] && ok "$helper picker cancellation does not launch Codex" || bad "$helper picker cancellation does not launch Codex"
done

offline=$(API_DOWN=1 run_picker q)
[[ "$offline" == *"gpt-6.1-sol medium"* ]] && ok "shows local model/effort without API" || bad "shows local model/effort without API" "$offline"

[[ "$offline" == *"API unavailable"* && "$offline" == *"--"* && "$offline" == *"sid-zelda"* ]] \
  && ok "keeps the local picker usable while the API is unavailable" \
  || bad "keeps the local picker usable while the API is unavailable" "$offline"

run_context_helper() {
  local helper="$1"
  shift
  (
    export KHEF_DIR="$d/khef"
    source "$CODEX_SHELL"
    "$helper" "$@"
  )
}

run_context_helper codeks500
[[ "$(<"$d/codeks-call")" == "-c model_context_window=500000 -c model_auto_compact_token_limit=450000" ]] \
  && ok "codeks500 sets the window and compaction threshold" \
  || bad "codeks500 sets the window and compaction threshold" "$(<"$d/codeks-call")"

run_context_helper codeks1m resume kevyn
[[ "$(<"$d/codeks-call")" == "resume kevyn -c model_context_window=1000000 -c model_auto_compact_token_limit=900000" ]] \
  && ok "codeks1m preserves resume arguments and sets context options" \
  || bad "codeks1m preserves resume arguments and sets context options" "$(<"$d/codeks-call")"

echo
echo "$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
