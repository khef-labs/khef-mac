#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
TEST_DIR="$(mktemp -d)"
trap 'rm -rf "$TEST_DIR"' EXIT
SID='00000000-0000-7000-8000-000000000123'

mkdir -p "$TEST_DIR/bin" "$TEST_DIR/home/.codex/sessions/2026/11/11" "$TEST_DIR/tmp"
printf '{"type":"session_meta","payload":{"id":"%s","cwd":"%s"}}\n' \
  "$SID" "$ROOT" > "$TEST_DIR/home/.codex/sessions/2026/11/11/session.jsonl"

cat > "$TEST_DIR/bin/codex" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" > "$CODEX_CALLED"
EOF
cat > "$TEST_DIR/bin/curl" <<'EOF'
#!/usr/bin/env bash
case "$*" in
  *'/api/session-identities/resolve/for-resume --data-urlencode nickname=flss --data assistant=codex-cli'*)
    printf '{"session_id":"%s"}\n' "$SID" ;;
  *'/api/active-sessions?assistant=codex-cli&status=active'*)
    [ "${API_DOWN:-0}" = 1 ] && exit 7
    printf '%s\n' "$ACTIVE_RESPONSE" ;;
  *'/api/active-sessions/register-codex'*)
    printf '{"session_id":"%s","nickname":"orsa"}\n' "$SID" ;;
  *) exit 0 ;;
esac
EOF
chmod +x "$TEST_DIR/bin/codex" "$TEST_DIR/bin/curl"

cd "$ROOT"
export HOME="$TEST_DIR/home" TMPDIR="$TEST_DIR/tmp" PATH="$TEST_DIR/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export CODEX_CALLED="$TEST_DIR/codex-called" SID

ACTIVE_RESPONSE=$(printf '{"sessions":[{"id":"%s","nickname":"orsa","pid":1234,"status":"active","assistant":{"handle":"codex-cli"}}]}' "$SID")
export ACTIVE_RESPONSE
if "$ROOT/lib/shell/codeks.sh" resume "$SID" </dev/null > "$TEST_DIR/active.log" 2>&1; then
  echo 'Active session resumed without confirmation' >&2
  exit 1
fi
grep -F "Warning: Codex session $SID (orsa) is already active (PID 1234)." "$TEST_DIR/active.log" >/dev/null
grep -F 'Resume cancelled.' "$TEST_DIR/active.log" >/dev/null
[ ! -f "$CODEX_CALLED" ]
echo 'active session requires explicit confirmation'

ACTIVE_RESPONSE='{"sessions":[]}'
export ACTIVE_RESPONSE
"$ROOT/lib/shell/codeks.sh" resume "$SID" </dev/null > "$TEST_DIR/inactive.log" 2>&1
[ "$(<"$CODEX_CALLED")" = "resume $SID" ]
echo 'inactive session resumes normally'

rm -f "$CODEX_CALLED"
API_DOWN=1 "$ROOT/lib/shell/codeks.sh" resume "$SID" </dev/null > "$TEST_DIR/offline.log" 2>&1
[ "$(<"$CODEX_CALLED")" = "resume $SID" ]
echo 'API outage does not block resume'

export KHEF_DIR="$ROOT"
source "$ROOT/lib/shell/codex.sh"
codeks500 resume flss </dev/null > "$TEST_DIR/nickname.log" 2>&1
[ "$(<"$CODEX_CALLED")" = "resume $SID -c model_context_window=500000 -c model_auto_compact_token_limit=450000" ]
echo '500K resume resolves nickname and forwards context overrides'

"$ROOT/lib/shell/codeks.sh" resume -c model_context_window=500000 -c model_auto_compact_token_limit=450000 </dev/null > "$TEST_DIR/picker-500.log" 2>&1
[ "$(<"$CODEX_CALLED")" = "resume -c model_context_window=500000 -c model_auto_compact_token_limit=450000" ]
echo '500K picker options pass through the wrapper'

"$ROOT/lib/shell/codeks.sh" resume -c model_context_window=1000000 -c model_auto_compact_token_limit=900000 </dev/null > "$TEST_DIR/picker-1m.log" 2>&1
[ "$(<"$CODEX_CALLED")" = "resume -c model_context_window=1000000 -c model_auto_compact_token_limit=900000" ]
echo '1M picker options pass through the wrapper'

codeks500 resume --last </dev/null > "$TEST_DIR/last-500.log" 2>&1
[ "$(<"$CODEX_CALLED")" = "resume --last -c model_context_window=500000 -c model_auto_compact_token_limit=450000" ]
echo 'resume options pass through without nickname lookup'
