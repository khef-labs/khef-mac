#!/usr/bin/env bash
set -euo pipefail

# Keep Python setup isolated from Homebrew/system site-packages.
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VENV_DIR="${ROOT_DIR}/apps/api/.venv"
REQ_FILE="${ROOT_DIR}/apps/api/requirements.txt"
IFS= read -r PINNED_PYTHON < "${ROOT_DIR}/.python-version"

if ! command -v uv >/dev/null 2>&1; then
  echo "Install uv (brew install uv), then re-run npm run python:setup." >&2
  exit 1
fi

if [[ -n "${1:-}" && "${1}" != "--lock" ]]; then
  echo "Usage: $0 [--lock]" >&2
  exit 1
fi

# Reject fallback interpreters before choosing the next installation method.
is_pinned_python() {
  [[ -x "${1}" ]] && "${1}" -c \
    'import sys; sys.exit(0 if ".".join(map(str, sys.version_info[:3])) == sys.argv[1] else 1)' \
    "${PINNED_PYTHON}" >/dev/null 2>&1
}

# `pyenv which` can fall back to a system executable when a version is missing.
# Look up the requested installation itself, even when shims are not on PATH.
PYTHON_BIN=""
if command -v pyenv >/dev/null 2>&1; then
  if PYENV_PREFIX="$(pyenv prefix "${PINNED_PYTHON}" 2>/dev/null)"; then
    PYTHON_BIN="${PYENV_PREFIX}/bin/python3"
  fi
fi
if ! is_pinned_python "${PYTHON_BIN}"; then
  PYTHON_BIN="$(uv python find --no-python-downloads "${PINNED_PYTHON}" 2>/dev/null || true)"
fi
if ! is_pinned_python "${PYTHON_BIN}"; then
  if ! uv python install "${PINNED_PYTHON}"; then
    echo "Install Python ${PINNED_PYTHON} with an up-to-date uv or pyenv, then re-run npm run python:setup." >&2
    exit 1
  fi
  PYTHON_BIN="$(uv python find --managed-python "${PINNED_PYTHON}" 2>/dev/null || true)"
fi
if ! is_pinned_python "${PYTHON_BIN}"; then
  echo "Could not resolve Python ${PINNED_PYTHON}. Upgrade uv or pyenv, install that exact version, then re-run npm run python:setup." >&2
  exit 1
fi

if [[ "${1:-}" == "--lock" ]]; then
  uv pip compile --python "${PYTHON_BIN}" --python-version "${PINNED_PYTHON}" \
    --universal --generate-hashes --upgrade --custom-compile-command "npm run python:lock" \
    "${ROOT_DIR}/apps/api/requirements.in" --output-file "${REQ_FILE}"
  exit 0
fi

if [[ -d "${VENV_DIR}" ]]; then
  if [[ ! -x "${VENV_DIR}/bin/python3" ]] || ! "${VENV_DIR}/bin/python3" -c \
    'import sys; sys.exit(0 if ".".join(map(str, sys.version_info[:3])) == sys.argv[1] else 1)' "${PINNED_PYTHON}"; then
    echo "Existing apps/api/.venv does not use Python ${PINNED_PYTHON}. Move it aside and re-run npm run python:setup." >&2
    exit 1
  fi
else
  "${PYTHON_BIN}" -m venv "${VENV_DIR}"
fi

uv pip sync --python "${VENV_DIR}/bin/python3" --require-hashes "${REQ_FILE}"
uv pip check --python "${VENV_DIR}/bin/python3"
echo "Khef Python ${PINNED_PYTHON} is ready at ${VENV_DIR}/bin/python3 (locked dependencies)."
