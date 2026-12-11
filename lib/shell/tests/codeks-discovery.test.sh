#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
TEST_DIR="$(mktemp -d)"
trap 'rc=$?; if [ "$rc" -ne 0 ]; then printf "codeks discovery fixture failed (rc=%s)\n" "$rc" >&2; for log in "$TEST_DIR"/*.log; do [ -f "$log" ] && { printf "%s:\n" "$log" >&2; tail -n 12 "$log" >&2; }; done; fi; rm -rf "$TEST_DIR"' EXIT

mkdir -p "$TEST_DIR/bin" "$TEST_DIR/home/.codex/sessions/2026/11/10" "$TEST_DIR/tmp"
OLD_FILE="$TEST_DIR/home/.codex/sessions/2026/11/10/old.jsonl"
NEW_FILE="$TEST_DIR/home/.codex/sessions/2026/11/10/new.jsonl"
printf '{"type":"session_meta","payload":{"id":"00000000-0000-7000-8000-000000000001","cwd":"%s"}}\n' "$ROOT" > "$OLD_FILE"

cat > "$TEST_DIR/bin/codex" <<'EOF'
#!/usr/bin/env bash
touch "$OLD_FILE"
printf '{"type":"session_meta","payload":{"id":"00000000-0000-7000-8000-000000000002","cwd":"%s"}}\n' "$PWD" > "$NEW_FILE"
for ((i=0; i<150; i++)); do
  [ -f "$TMPDIR/khef-codex-session-$PPID.env" ] && break
  sleep 0.1
done
EOF
cat > "$TEST_DIR/bin/curl" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$CURL_LOG"
if [[ "$*" == *register-codex* ]]; then
  case "$*" in
    *TERM-A.jsonl*) id='00000000-0000-7000-8000-00000000000a' ;;
    *TERM-B.jsonl*) id='00000000-0000-7000-8000-00000000000b' ;;
    *) id='00000000-0000-7000-8000-000000000002' ;;
  esac
  printf '{"session_id":"%s","nickname":"bunni"}\n' "$id"
fi
EOF
cat > "$TEST_DIR/bin/lsof" <<'EOF'
#!/usr/bin/env bash
# Codex closes its transcript between writes: there is no JSONL descriptor.
exit 0
EOF
chmod +x "$TEST_DIR/bin/codex" "$TEST_DIR/bin/curl" "$TEST_DIR/bin/lsof"

cd "$ROOT"
export HOME="$TEST_DIR/home" TMPDIR="$TEST_DIR/tmp" PATH="$TEST_DIR/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export OLD_FILE NEW_FILE CURL_LOG="$TEST_DIR/curl.log" ITERM_SESSION_ID="w0t0:TEST-TERM"
"$ROOT/lib/shell/codeks.sh" > "$TEST_DIR/output.log" 2>&1

grep -F "\"file_path\":\"$NEW_FILE\"" "$CURL_LOG" | grep -F '"terminal_session_id":"TEST-TERM"' >/dev/null
if grep -F "\"file_path\":\"$OLD_FILE\"" "$CURL_LOG" >/dev/null; then
  echo 'Registered an older transcript touched after launch' >&2
  exit 1
fi
echo 'codeks discovered the new closed transcript and preserved its iTerm ID'

# Two fresh sessions in one cwd must not claim one another's transcript while
# the first file is the only candidate on disk.
cat > "$TEST_DIR/bin/codex" <<'EOF'
#!/usr/bin/env bash
term="${ITERM_SESSION_ID##*:}"
file="$HOME/.codex/sessions/2026/11/10/$term.jsonl"
case "$term" in
  TERM-A) id='00000000-0000-7000-8000-00000000000a' ;;
  TERM-B) id='00000000-0000-7000-8000-00000000000b' ;;
  *) id='00000000-0000-7000-8000-000000000002' ;;
esac
printf '{"type":"session_meta","payload":{"id":"%s","cwd":"%s"}}\n' "$id" "$PWD" > "$file"
for ((i=0; i<150; i++)); do
  [ -f "$TMPDIR/khef-codex-session-$PPID.env" ] && break
  sleep 0.1
done
EOF
chmod +x "$TEST_DIR/bin/codex"
: > "$CURL_LOG"
( ITERM_SESSION_ID='w0t0:TERM-A' "$ROOT/lib/shell/codeks.sh" > "$TEST_DIR/a.log" 2>&1 ) & first=$!
sleep 0.1
( ITERM_SESSION_ID='w0t0:TERM-B' "$ROOT/lib/shell/codeks.sh" > "$TEST_DIR/b.log" 2>&1 ) & second=$!
wait "$first"
wait "$second"

for term in TERM-A TERM-B; do
  file="$HOME/.codex/sessions/2026/11/10/$term.jsonl"
  grep -F "\"file_path\":\"$file\"" "$CURL_LOG" | grep -F "\"terminal_session_id\":\"$term\"" >/dev/null
done
grep -F 'Codex session: 00000000-0000-7000-8000-00000000000a' "$TEST_DIR/a.log" >/dev/null
grep -F 'Codex session: 00000000-0000-7000-8000-00000000000b' "$TEST_DIR/b.log" >/dev/null
if [ "$(grep -c 'register-codex' "$CURL_LOG")" -ne 2 ]; then
  echo 'Concurrent launches registered the wrong number of transcripts' >&2
  exit 1
fi
echo 'concurrent codeks launches in one cwd registered their own transcripts'

# The lock file may outlive a wrapper; the kernel lock must not.
lock_key=$(printf '%s' "$ROOT" | shasum -a 256 | cut -d' ' -f1)
lock_file="$TMPDIR/khef-codeks-launch-locks/$lock_key.lock"
touch "$lock_file"
: > "$CURL_LOG"
ITERM_SESSION_ID='w0t0:STALE-TERM' "$ROOT/lib/shell/codeks.sh" > "$TEST_DIR/stale.log" 2>&1
grep -F '"terminal_session_id":"STALE-TERM"' "$CURL_LOG" | grep -F '/STALE-TERM.jsonl' >/dev/null
echo 'codeks ignored an unowned lock file'

# If the first process never produces a transcript, a second launch must fail
# explicitly after its wait limit instead of hanging before Codex starts.
cat > "$TEST_DIR/bin/codex" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$ITERM_SESSION_ID" >> "$LAUNCHED_LOG"
sleep 5
EOF
chmod +x "$TEST_DIR/bin/codex"
export LAUNCHED_LOG="$TEST_DIR/launched.log"
( ITERM_SESSION_ID='w0t0:NO-FILE-A' "$ROOT/lib/shell/codeks.sh" > "$TEST_DIR/no-file-a.log" 2>&1 ) & first=$!
sleep 0.5
if ITERM_SESSION_ID='w0t0:NO-FILE-B' KHEF_CODEKS_LOCK_WAIT_S=2 "$ROOT/lib/shell/codeks.sh" > "$TEST_DIR/no-file-b.log" 2>&1; then
  echo 'Second codeks launch unexpectedly acquired a held discovery lock' >&2
  exit 1
fi
grep -F 'waited 2s for another launch' "$TEST_DIR/no-file-b.log" >/dev/null
wait "$first"
[ "$(wc -l < "$LAUNCHED_LOG")" -eq 1 ]
echo 'codeks timed out explicitly when an earlier launch had no transcript'

# SIGKILL skips the wrapper's EXIT trap. Its background discovery process must
# notice the missing parent and close the inherited kernel lock itself.
cat > "$TEST_DIR/bin/codex" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$$" > "$FAKE_CODEX_PID_FILE"
sleep 12
EOF
chmod +x "$TEST_DIR/bin/codex"
export FAKE_CODEX_PID_FILE="$TEST_DIR/fake-codex.pid"
ITERM_SESSION_ID='w0t0:KILLED-WRAPPER' "$ROOT/lib/shell/codeks.sh" > "$TEST_DIR/killed.log" 2>&1 & wrapper=$!
for ((i=0; i<50; i++)); do
  [ -f "$FAKE_CODEX_PID_FILE" ] && break
  sleep 0.1
done
[ -f "$FAKE_CODEX_PID_FILE" ]
exec 9> "$lock_file"
if lockf -s -t 0 9; then
  echo 'Discovery lock was not held before the wrapper was killed' >&2
  exit 1
fi
kill -KILL "$wrapper"
wait "$wrapper" 2>/dev/null || true
if ! lockf -s -t 4 9; then
  echo 'Orphaned discovery kept the lock after its wrapper died' >&2
  exit 1
fi
exec 9>&-
kill -TERM "$(<"$FAKE_CODEX_PID_FILE")" 2>/dev/null || true
echo 'orphaned discovery released its lock after wrapper SIGKILL'
