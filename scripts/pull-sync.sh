#!/usr/bin/env bash
# Pull the current branch, then run only the local update steps affected by
# files changed by that pull. The API and UI dev servers hot reload on their own.
set -Eeuo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

PLAN_ONLY=0
if [[ ( "${1:-}" == "--plan-from" || "${1:-}" == "--retry-from" ) && $# -eq 2 ]]; then
  if [[ "$1" == "--plan-from" ]]; then PLAN_ONLY=1; fi
  BEFORE="$(git rev-parse --verify "${2}^{commit}")"
elif [[ $# -ne 0 ]]; then
  echo 'Usage: npm run pull:sync [-- --plan-from|--retry-from <commit>]' >&2
  exit 2
else
  BEFORE="$(git rev-parse HEAD)"
  git pull --rebase --autostash origin
fi

AFTER="$(git rev-parse HEAD)"
if [[ "$PLAN_ONLY" -eq 0 ]]; then
  # A successful sync on another branch must not consume this branch's retry.
  branch_ref="$(git symbolic-ref --quiet HEAD || printf 'detached-%s' "$BEFORE")"
  branch_key="$(printf '%s' "$branch_ref" | git hash-object --stdin)"
  PENDING_FILE="$(git rev-parse --git-path "khef-pull-sync-pending/$branch_key")"
  if [[ -f "$PENDING_FILE" ]]; then
    IFS= read -r pending_base < "$PENDING_FILE"
    BEFORE="$(git rev-parse --verify "${pending_base}^{commit}")"
    echo "Retrying unfinished sync from $BEFORE"
  fi
fi
if [[ "$BEFORE" == "$AFTER" ]]; then
  echo 'No commits changed; nothing to sync.'
  exit 0
fi

if [[ "$PLAN_ONLY" -eq 0 ]]; then
  mkdir -p "$(dirname "$PENDING_FILE")"
  printf '%s\n' "$BEFORE" > "$PENDING_FILE.tmp.$$"
  mv "$PENDING_FILE.tmp.$$" "$PENDING_FILE"
  trap 'echo "Pull sync failed. Fix the error and rerun npm run pull:sync, or npm run pull:sync -- --retry-from $BEFORE to retry without pulling." >&2' ERR
fi

echo "Checking changes in $BEFORE..$AFTER"
root_install=0 api_install=0 ui_install=0 mcp_install=0
kvec_build=0 mcp_build=0 migrate=0 seed_sync=0 kdag_seed=0 skills_sync=0 commands_sync=0
claude_hooks=0 codex_hooks=0
api_changed=0 ui_changed=0

mkdir -p "$ROOT_DIR/shadow"
CHANGE_LIST="$(mktemp "$ROOT_DIR/shadow/pull-sync.XXXXXX")"
trap 'rm -f "$CHANGE_LIST"' EXIT
if ! git diff --name-only -z "$BEFORE" "$AFTER" -- > "$CHANGE_LIST"; then
  echo "Could not determine changed paths. Retry npm run pull:sync, or npm run pull:sync -- --retry-from $BEFORE without pulling." >&2
  exit 1
fi

while IFS= read -r -d '' path; do
  case "$path" in
    package.json|package-lock.json) root_install=1 ;;
    apps/api/package.json|apps/api/package-lock.json) api_install=1 ;;
    apps/ui/package.json|apps/ui/package-lock.json) ui_install=1 ;;
    apps/api/mcp-server/package.json|apps/api/mcp-server/package-lock.json)
      mcp_install=1; mcp_build=1 ;;
  esac
  case "$path" in
    packages/kvec/*) kvec_build=1 ;;
    apps/api/mcp-server/src/*|apps/api/mcp-server/scripts/*|apps/api/mcp-server/tsconfig.json)
      mcp_build=1 ;;
    apps/api/db/migrate/*) migrate=1 ;;
    apps/api/db/seed/definitions/*|apps/api/db/seed/prompts/*|apps/api/db/seed/triggers/*|apps/api/db/seed/schedules/*|apps/api/db/seed/definitions.ts|apps/api/db/seed/prompts.ts|apps/api/db/seed/triggers.ts|apps/api/db/seed/schedules.ts|apps/api/db/seed/seed-kdag.ts)
      kdag_seed=1 ;;
      apps/api/db/seed/*) seed_sync=1 ;;
      apps/api/lib/prompts/*|apps/api/lib/agents/*|apps/api/lib/output-styles/*)
        commands_sync=1 ;;
    apps/api/lib/skills/*) skills_sync=1 ;;
    lib/utils/hooks/*) claude_hooks=1 ;;
    lib/shell/*hook*) codex_hooks=1 ;;
    apps/api/src/*) api_changed=1 ;;
    apps/ui/src/*) ui_changed=1 ;;
  esac
done < "$CHANGE_LIST"

run() {
  printf '+'
  printf ' %q' "$@"
  printf '\n'
  if [[ "$PLAN_ONLY" -eq 0 ]]; then "$@"; fi
}

# Install dependencies before compiling code that imports them.
if [[ "$root_install" -eq 1 ]]; then run npm install; fi
if [[ "$api_install" -eq 1 ]]; then run npm --prefix apps/api install; fi
if [[ "$ui_install" -eq 1 ]]; then run npm --prefix apps/ui install; fi
if [[ "$mcp_install" -eq 1 ]]; then run npm --prefix apps/api/mcp-server install; fi
if [[ "$kvec_build" -eq 1 ]]; then run npm run -w @khef/kvec build; fi
if [[ "$mcp_build" -eq 1 ]]; then run npm run mcp:build; fi
if [[ "$migrate" -eq 1 ]]; then run npm run db:migrate; fi
if [[ "$seed_sync" -eq 1 ]]; then
  run bash scripts/wait-for-api.sh
  run npm run db:seed:sync
else
  if [[ "$kdag_seed" -eq 1 ]]; then run npm run db:seed:kdag; fi
  # These copy directly from this checkout and write only differing contents.
  # Commands sync includes skills, agents, and output styles for both assistants.
  if [[ "$commands_sync" -eq 1 ]]; then
    run npm run commands:sync
  elif [[ "$skills_sync" -eq 1 ]]; then
    run npm run skills:sync
  fi
fi
if [[ "$claude_hooks" -eq 1 ]]; then run npm run hooks:install; fi
if [[ "$codex_hooks" -eq 1 ]]; then run npm run codex:hooks:install; fi

if [[ "$api_changed" -eq 1 || "$ui_changed" -eq 1 ]]; then
  echo 'API/UI source changed: running development servers hot reload.'
fi
if [[ "$mcp_build" -eq 1 ]]; then
  echo 'Start a new Claude or Codex session to load the rebuilt MCP tools.'
elif [[ "$commands_sync" -eq 1 || "$skills_sync" -eq 1 || "$seed_sync" -eq 1 ]]; then
  echo 'Start a new Claude or Codex session to load updated skills or instructions.'
fi
if [[ "$PLAN_ONLY" -eq 1 ]]; then
  echo 'Plan only; no pull or update commands were run.'
else
  rm -f "$PENDING_FILE"
  echo 'Pull sync complete.'
fi
