#!/usr/bin/env bash
set -uo pipefail

# Ensure apps/api/.env has a KAPI_SECRET_KEY so kapi "secret" environment vars
# can be stored (AES-256-GCM at rest). Without it, saving a secret var fails
# with "KAPI_SECRET_KEY is not configured".
#
# Idempotent: if an uncommented KAPI_SECRET_KEY=<value> already exists, this is
# a no-op. Otherwise it generates a 32-byte base64 key and appends it. Mirrors
# the `cp -n` spirit of `npm run setup` — safe to run repeatedly.
#
# The key is PER-MACHINE: a secret encrypted on one machine can only be
# decrypted where the SAME key is present. To share secrets across machines,
# copy the same KAPI_SECRET_KEY value into each machine's apps/api/.env.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="${ROOT_DIR}/apps/api/.env"

if [[ ! -f "${ENV_FILE}" ]]; then
  echo "Skipping kapi secret key: ${ENV_FILE} not found." >&2
  echo "Run 'npm run setup' first (it copies .env.example to .env)." >&2
  exit 0
fi

# Already set (uncommented, non-empty value)? Nothing to do.
if grep -Eq '^[[:space:]]*KAPI_SECRET_KEY=.+' "${ENV_FILE}"; then
  echo "KAPI_SECRET_KEY already set in apps/api/.env — leaving it unchanged."
  exit 0
fi

if ! command -v openssl >/dev/null 2>&1; then
  echo "Cannot generate KAPI_SECRET_KEY: openssl is not on PATH." >&2
  echo "Generate a 32-byte key yourself and add it to apps/api/.env, e.g.:" >&2
  echo "  KAPI_SECRET_KEY=\$(openssl rand -base64 32)" >&2
  exit 0
fi

KEY="$(openssl rand -base64 32)"

# If a commented placeholder exists (from .env.example), replace it in place so
# we don't leave a dangling '# KAPI_SECRET_KEY=' above the real value.
if grep -Eq '^[[:space:]]*#[[:space:]]*KAPI_SECRET_KEY=' "${ENV_FILE}"; then
  # Use a tmp file + mv for portable in-place editing (no sed -i portability mess).
  TMP="$(mktemp)"
  while IFS= read -r line || [[ -n "$line" ]]; do
    if [[ "$line" =~ ^[[:space:]]*#[[:space:]]*KAPI_SECRET_KEY= ]]; then
      printf 'KAPI_SECRET_KEY=%s\n' "$KEY"
    else
      printf '%s\n' "$line"
    fi
  done < "${ENV_FILE}" > "${TMP}"
  mv "${TMP}" "${ENV_FILE}"
else
  printf '\n# Kapi secret env vars (AES-256-GCM). Per-machine key; see .env.example.\nKAPI_SECRET_KEY=%s\n' "$KEY" >> "${ENV_FILE}"
fi

echo "Generated KAPI_SECRET_KEY (32 bytes base64) and wrote it to apps/api/.env."
echo "Restart the API (npm run dev:api) so it picks up the new key."
exit 0
