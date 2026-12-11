#!/usr/bin/env bash

set -e

set -a
if [ -f .env ]; then
  # shellcheck disable=SC1091
  source .env 2>/dev/null || true
fi
set +a

API_PID=""
EMBED_PID=""
FORCE_RESTART=1
EMBED_SKIP=0
LOCK_FILE="/tmp/khef-dev-all.lock"

for arg in "$@"; do
  case "$arg" in
    --force-restart)
      FORCE_RESTART=1
      ;;
    --no-force)
      FORCE_RESTART=0
      ;;
  esac
done

# Require the pinned project environment instead of drifting to a system Python.
EMBED_PYTHON="$PWD/.venv/bin/python3"
IFS= read -r PINNED_PYTHON < ../../.python-version
if [ ! -x "$EMBED_PYTHON" ] || ! "$EMBED_PYTHON" -c \
  'import sys; sys.exit(0 if ".".join(map(str, sys.version_info[:3])) == sys.argv[1] else 1)' "$PINNED_PYTHON"; then
  echo "[dev:all] Python $PINNED_PYTHON project environment missing. Run npm run python:setup from the repository root." >&2
  exit 1
fi
if ! "$EMBED_PYTHON" -c 'import importlib.util, sys; sys.exit(0 if importlib.util.find_spec("sentence_transformers") else 1)'; then
  echo "[dev:all] Python embedding dependencies missing. Run npm run python:setup." >&2
  exit 1
fi
# Python subprocesses launched by the API use the same project environment.
export PATH="$PWD/.venv/bin:$PATH"
echo "[dev:all] embedding Python: $EMBED_PYTHON ($PINNED_PYTHON)"

# ── Docker preflight ────────────────────────────────────────────────────────
# The API is useless without the khef Postgres container, so check before
# doing anything destructive (lock takeover, port kills). The daemon probe is
# time-bounded: a stopped daemon fails fast, but a starved or wedged daemon
# (host thrash, Docker Desktop control-plane hang) blocks every docker CLI
# call indefinitely — without the guard this script would sit here silently.
DOCKER_PROBE_TIMEOUT="${DOCKER_PROBE_TIMEOUT:-10}"
PG_CONTAINER="${POSTGRES_CONTAINER:-khef}"
PROBE_OUT=$(mktemp)
probe_docker() {
  docker ps --format '{{.Names}}' > "$PROBE_OUT" 2>/dev/null &
  local probe_pid=$!
  for (( i = 0; i < DOCKER_PROBE_TIMEOUT * 10; i++ )); do
    if ! kill -0 "$probe_pid" 2>/dev/null; then
      wait "$probe_pid"
      return $?
    fi
    sleep 0.1
  done
  kill "$probe_pid" 2>/dev/null || true
  wait "$probe_pid" 2>/dev/null || true
  return 2
}

if probe_docker; then
  :
else
  probe_status=$?
  if [ "$probe_status" -eq 2 ]; then
    rm -f "$PROBE_OUT"
    echo "[dev:all] docker daemon unresponsive after ${DOCKER_PROBE_TIMEOUT}s." >&2
    echo "[dev:all] Check host memory pressure and Docker Desktop's control plane." >&2
    exit 1
  fi
  if [ "$(uname -s)" != Darwin ] || ! open -a Docker; then
    rm -f "$PROBE_OUT"
    echo "[dev:all] docker is not running and Docker Desktop could not be opened." >&2
    exit 1
  fi
  echo "[dev:all] starting Docker Desktop; waiting for the daemon"
  docker_ready=0
  for (( attempt = 0; attempt < 60; attempt++ )); do
    if probe_docker; then
      docker_ready=1
      break
    else
      probe_status=$?
      if [ "$probe_status" -eq 2 ]; then
        rm -f "$PROBE_OUT"
        echo "[dev:all] docker daemon became unresponsive while starting." >&2
        exit 1
      fi
    fi
    sleep 2
  done
  if [ "$docker_ready" -eq 0 ]; then
    rm -f "$PROBE_OUT"
    echo "[dev:all] docker daemon did not become ready within 2 minutes." >&2
    exit 1
  fi
fi
if ! grep -qx "$PG_CONTAINER" "$PROBE_OUT"; then
  rm -f "$PROBE_OUT"
  echo "[dev:all] postgres container '$PG_CONTAINER' is not running — run: npm run db:up" >&2
  exit 1
fi
rm -f "$PROBE_OUT"
echo "[dev:all] docker up, container '$PG_CONTAINER' running"

# Verify ownership from live processes, not the advisory PID file. Older launchers
# can lose that file and continue respawning servers in the background.
process_args=(--api-dir "$PWD" --api-port "${PORT:-3201}")
if [ "$FORCE_RESTART" -eq 1 ]; then
  process_args+=(--force)
fi
"$EMBED_PYTHON" "$(dirname "${BASH_SOURCE[0]}")/dev-api-processes.py" "${process_args[@]}"

echo "$$" > "$LOCK_FILE"

cleanup() {
  # Only current children are ours to signal; historical respawn PIDs may be reused.
  for pid in "$EMBED_PID" "$API_PID"; do
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
    fi
  done
  wait 2>/dev/null || true
  # A replacement may already have published its own ownership.
  if [ "$(cat "$LOCK_FILE" 2>/dev/null)" = "$$" ]; then
    rm -f "$LOCK_FILE"
  fi
}

# Signal handlers must terminate the loop, never clean up and then resume it.
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Rebuild @khef/kvec before starting. The API loads the compiled dist
# (package.json main: dist/index.js), not the TypeScript source — a git pull
# that updates packages/kvec/src without a rebuild leaves the API running
# stale code (DBG-001 recurrence). tsc is a no-op-fast few seconds when
# nothing changed; a broken kvec build aborts startup (set -e) instead of
# silently starting with old behavior.
echo "[dev:all] building @khef/kvec"
npm run build --prefix ../../packages/kvec

if [ "$EMBED_SKIP" -eq 0 ]; then
  "$EMBED_PYTHON" src/services/vector/embed_server.py &
  EMBED_PID="$!"
fi

tsx watch --exclude '../../packages/kvec/**' src/index.ts &
API_PID="$!"

while true; do
  if [ -n "$API_PID" ] && ! kill -0 "$API_PID" 2>/dev/null; then
    exit_code=0
    wait "$API_PID" || exit_code=$?
    exit "$exit_code"
  fi
  if [ "$EMBED_SKIP" -eq 0 ] && [ -n "$EMBED_PID" ]; then
    if ! kill -0 "$EMBED_PID" 2>/dev/null; then
      exited_embed_pid="$EMBED_PID"
      embed_exit=0
      wait "$EMBED_PID" || embed_exit=$?
      EMBED_PID=""
      if [ "$embed_exit" -eq 78 ]; then
        echo "[dev:all] embedding port conflict; stopping instead of respawning competing servers." >&2
        exit "$embed_exit"
      fi
      echo "[dev:all] embed server (pid $exited_embed_pid, status $embed_exit) exited; respawning"
      "$EMBED_PYTHON" src/services/vector/embed_server.py &
      EMBED_PID="$!"
    fi
  fi

  sleep 0.5
done
