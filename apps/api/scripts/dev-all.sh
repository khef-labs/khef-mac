#!/usr/bin/env bash

set -e

set -a
if [ -f .env ]; then
  # shellcheck disable=SC1091
  source .env 2>/dev/null || true
fi
set +a

PIDS=()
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

# ── Docker preflight ────────────────────────────────────────────────────────
# The API is useless without the khef Postgres container, so check before
# doing anything destructive (lock takeover, port kills). The daemon probe is
# time-bounded: a stopped daemon fails fast, but a starved or wedged daemon
# (host thrash, Docker Desktop control-plane hang) blocks every docker CLI
# call indefinitely — without the guard this script would sit here silently.
DOCKER_PROBE_TIMEOUT="${DOCKER_PROBE_TIMEOUT:-10}"
PG_CONTAINER="${POSTGRES_CONTAINER:-khef}"
PROBE_OUT=$(mktemp)
docker ps --format '{{.Names}}' > "$PROBE_OUT" 2>/dev/null &
PROBE_PID=$!
probe_done=0
for (( i = 0; i < DOCKER_PROBE_TIMEOUT * 10; i++ )); do
  if ! kill -0 "$PROBE_PID" 2>/dev/null; then probe_done=1; break; fi
  sleep 0.1
done
if [ "$probe_done" -eq 0 ]; then
  kill "$PROBE_PID" 2>/dev/null || true
  rm -f "$PROBE_OUT"
  echo "[dev:all] docker daemon unresponsive after ${DOCKER_PROBE_TIMEOUT}s." >&2
  echo "[dev:all] Either the host is thrashing (check memory pressure / swap first —" >&2
  echo "[dev:all] a starved daemon recovers when the host does) or Docker Desktop's" >&2
  echo "[dev:all] control plane is wedged (restart Docker Desktop if the host is idle)." >&2
  exit 1
fi
if ! wait "$PROBE_PID"; then
  rm -f "$PROBE_OUT"
  echo "[dev:all] docker is not running — start Docker Desktop, then retry." >&2
  exit 1
fi
if ! grep -qx "$PG_CONTAINER" "$PROBE_OUT"; then
  rm -f "$PROBE_OUT"
  echo "[dev:all] postgres container '$PG_CONTAINER' is not running — run: npm run db:up" >&2
  exit 1
fi
rm -f "$PROBE_OUT"
echo "[dev:all] docker up, container '$PG_CONTAINER' running"

if [ -f "$LOCK_FILE" ]; then
  existing_pid=$(cat "$LOCK_FILE" 2>/dev/null || true)
  if [ -n "$existing_pid" ] && kill -0 "$existing_pid" 2>/dev/null; then
    if [ "$FORCE_RESTART" -eq 1 ]; then
      echo "[dev:all] stopping existing dev-all process ($existing_pid)"
      kill "$existing_pid" 2>/dev/null || true
      rm -f "$LOCK_FILE"
    else
      echo "[dev:all] dev-all already running (pid $existing_pid); use --no-force to keep it running"
      exit 1
    fi
  else
    rm -f "$LOCK_FILE"
  fi
fi

echo "$$" > "$LOCK_FILE"

# Rebuild @khef/kvec before starting. The API loads the compiled dist
# (package.json main: dist/index.js), not the TypeScript source — a git pull
# that updates packages/kvec/src without a rebuild leaves the API running
# stale code (DBG-001 recurrence). tsc is a no-op-fast few seconds when
# nothing changed; a broken kvec build aborts startup (set -e) instead of
# silently starting with old behavior.
echo "[dev:all] building @khef/kvec"
npm run build --prefix ../../packages/kvec

# Prefer the project venv if setup-python.sh created one (PEP 668 / Homebrew).
# CWD here is apps/api when invoked via `npm run dev:api`.
if [ -x ".venv/bin/python3" ]; then
  EMBED_PYTHON=".venv/bin/python3"
else
  EMBED_PYTHON="python3"
fi

cleanup() {
  rm -f "$LOCK_FILE"
  for pid in "${PIDS[@]}"; do
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
    fi
  done
  wait 2>/dev/null || true
}

trap cleanup INT TERM EXIT

if lsof -ti:9100 >/dev/null 2>&1; then
  if [ "$FORCE_RESTART" -eq 1 ]; then
    echo "[dev:all] stopping existing embed server on 9100"
    lsof -ti:9100 | xargs kill 2>/dev/null || true
    sleep 0.5
  else
    echo "[dev:all] embed server already running on 9100; use --force-restart to restart"
    EMBED_SKIP=1
  fi
fi

if lsof -ti:3200 >/dev/null 2>&1; then
  if [ "$FORCE_RESTART" -eq 1 ]; then
    echo "[dev:all] stopping existing API server on 3200"
    lsof -ti:3200 | xargs kill 2>/dev/null || true
  else
    echo "[dev:all] API server already running on 3200; use --force-restart to restart"
    exit 1
  fi
fi

if [ "$EMBED_SKIP" -eq 0 ]; then
  "$EMBED_PYTHON" src/services/vector/embed_server.py &
  EMBED_PID="$!"
  PIDS+=("$EMBED_PID")
fi

tsx watch --exclude '../../packages/kvec/**' src/index.ts &
API_PID="$!"
PIDS+=("$API_PID")

while true; do
  if [ "$EMBED_SKIP" -eq 0 ] && [ -n "$EMBED_PID" ]; then
    if ! kill -0 "$EMBED_PID" 2>/dev/null; then
      echo "[dev:all] embed server (pid $EMBED_PID) exited; respawning"
      "$EMBED_PYTHON" src/services/vector/embed_server.py &
      EMBED_PID="$!"
      PIDS+=("$EMBED_PID")
    fi
  fi

  if [ -n "$API_PID" ] && ! kill -0 "$API_PID" 2>/dev/null; then
    exit_code=0
    wait "$API_PID" || exit_code=$?
    cleanup
    exit "$exit_code"
  fi
  sleep 0.5
done
