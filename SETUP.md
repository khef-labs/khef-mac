# Khef Setup

Instructions for Claude to bootstrap and verify the khef project.
When the user says "run khef", follow these steps in order.

## Step 1: Prerequisites

- Verify Docker is installed and running: `docker info`
- Install and select the Node.js version pinned in `.nvmrc` (26.14.0): `nvm install && nvm use`, then verify with `node --version`. Homebrew users can run `brew upgrade node` and verify the installed version meets the minimum in `package.json`.
  - If wrong version: try `source ~/.nvm/nvm.sh && nvm use` (reads `.nvmrc`).
  - If nvm is unavailable, use an installation meeting the Node minimum in `package.json` (26.14.0 or newer).
- After a Node/Homebrew upgrade, rebuild the API sandbox addon with `npm --prefix apps/api rebuild isolated-vm`. Its compiled binary can reference Homebrew library versions that were replaced (for example, `libsimdjson`); a TypeScript build alone does not rebuild it. Verify it loads with `cd apps/api && node -e "const ivm = require('isolated-vm'); const isolate = new ivm.Isolate({ memoryLimit: 32 }); console.log(isolate.createContextSync().evalSync('6 * 7')); isolate.dispose()"` (prints `42`), then restart the API.
- Verify npm version is 11+: `npm --version`
  - If below 11: `npm install -g npm@latest` (avoids lockfile format diffs across machines)
- Check if npm dependencies are installed: if `node_modules/` is missing or stale, run `npm install && npm run install:all`
- Install Playwright Chromium (needed for Kroki diagram rendering and UI tests): `npx playwright install chromium`

## Step 2: Database

> If `apps/api/.env` doesn't exist yet, do Step 3 first — `db:up` reads `apps/api/.env` for postgres user/port and will fail otherwise.

- Check for existing khef containers: `docker ps -a --filter name=khef`
  - If postgres container is running and healthy → skip to Step 3
  - If stopped → `docker start khef khef-kroki khef-kroki-mermaid`, wait for healthy
  - If not found → `npm run db:up`, wait for healthy
- Run migrations: `npm run db:migrate`
- Run seeds: `npm run db:seed`

## Step 3: Environment files

- Check if `apps/api/.env` exists
  - If not, copy from `apps/api/.env.example`
- Check if `apps/ui/.env` exists
  - If not, copy from `apps/ui/.env.example`
- Read port values from env files:
  - `PORT` from `apps/api/.env` (API server, default 3201)
  - `POSTGRES_PORT` from `apps/api/.env` (database, default 5533)
  - `KROKI_PORT` from `apps/api/.env` (diagram service, default 8101)
  - `KHEF_UI_PORT` from `apps/ui/.env` (UI dev server, default 5174)
  - `KHEF_PROXY_PORT` from `apps/ui/.env` (API proxy, default 5175)
- Check for port conflicts: `lsof -i :$PORT`, `lsof -i :$POSTGRES_PORT`, `lsof -i :$KROKI_PORT`, `lsof -i :$KHEF_UI_PORT`, `lsof -i :$KHEF_PROXY_PORT`
  - If conflicts found: identify what's using the port, warn user, suggest alternative

## Step 4: Vector Search (kvec)

kvec uses pgvector (already in the PostgreSQL container) and a Python sidecar for embeddings. No external vector DB needed.

Khef pins Python **3.12.16** in `.python-version` and always runs its Python services from `apps/api/.venv`. System/Homebrew Python upgrades do not change this environment.

1. Install `uv` if needed: `brew install uv` (or use its official installer on Linux).
2. Run `npm run python:setup` from the repository root. The script uses the exact pinned pyenv interpreter when available, otherwise finds or installs it with uv, creates the isolated venv, and syncs the hashed dependency lock.
3. If uv cannot download the pinned patch release yet, update your version manager or install it from source with an up-to-date pyenv: `pyenv install 3.12.16`. Re-run setup afterward. Do not substitute an arbitrary system Python.
4. Start the normal development launcher. It prints the selected interpreter and rejects missing or mismatched environments with setup instructions.

The launcher starts the embedding sidecar and puts the venv first on the API's PATH, covering Python subprocesses such as AST chunking. To run the sidecar separately, use `npm run embed:server --prefix apps/api`; health is available at `http://localhost:9100/health`. It requires `VECTOR_ENABLED=true` and the existing cached embedding model.

`npm run dev:api` lists and stops existing Khef API launchers, watchers, and embedding processes from this checkout, including hidden processes with no PID file. It pauses controllers to prevent respawns, gives services time to terminate, then kills verified survivors. Process identity is rechecked before each signal. The configured `PORT` (default 3201) and embedding port 9100 must be free before starting; unrelated or unverified listeners cause an error and are never killed. UI launchers and MCP clients are excluded.

Use `npm run dev:api -- --no-force` to report existing processes and exit without stopping them. The default replaces verified Khef processes automatically; no confirmation is required.

The embedding sidecar reserves its port before loading the model. An occupied port exits with status 78, and the launcher stops instead of repeatedly allocating competing models. Check the listener with `lsof -nP -iTCP:9100 -sTCP:LISTEN` and stop the conflicting launcher before retrying. Launcher replacement verifies that previous processes are gone; signal shutdown ends the respawn loop and only removes its own advisory lock file.

Lifecycle checks use isolated fake services and temporary ports: `apps/api/.venv/bin/python3 scripts/tests/dev-api-processes.test.py`, `apps/api/.venv/bin/python3 scripts/tests/dev-all-lifecycle.test.py` and `apps/api/.venv/bin/python3 scripts/tests/embed-startup.test.py`.

### Updating Python dependencies

- Edit direct dependencies in `apps/api/requirements.in`.
- Run `npm run python:lock` to regenerate the universal, exact-version, SHA-hashed `apps/api/requirements.txt` lock, then `npm run python:setup` to sync it. Lock regeneration upgrades compatible dependency versions; verify embedding inference and AST chunking afterward.
- For a Python patch upgrade, update `.python-version`, install that interpreter, move the existing venv aside, and rerun lock/setup. Keep the old environment until verification passes.
- Verify the environment with `apps/api/.venv/bin/python3 scripts/tests/python-launcher.test.py` and `apps/api/.venv/bin/python3 scripts/tests/python-runtime-smoke.py`. The latter loads the cached model on a temporary port and exercises HTTP embedding and AST chunking; it does not start the API.
- Do not install packages globally or use `--break-system-packages`. Re-running setup restores the locked environment without changing system packages.

## Step 5: Build and configure MCP server

- Build: `npm run mcp:build`
- Check if `~/.claude.json` has a `khef` entry under `mcpServers`
  - If missing, add it using the project path and `$PORT` from Step 3:
    ```json
    {
      "mcpServers": {
        "khef": {
          "type": "stdio",
          "command": "node",
          "args": ["<project-root>/apps/api/mcp-server/build/index.js"],
          "env": {
            "KHEF_API_URL": "http://localhost:$PORT",
            "KHEF_DATABASE_URL": "postgresql://postgres@localhost:$POSTGRES_PORT/khef"
          }
        }
      }
    }
    ```
  - `<project-root>` is the absolute path to the khef repo
  - `$PORT` is the API port from `apps/api/.env`
  - `$POSTGRES_PORT` is the database port from `apps/api/.env`
  - If entry exists, verify the `args` path, `KHEF_API_URL` port, and `KHEF_DATABASE_URL` port match
- If MCP config was added or changed: tell user to restart Claude Code, then re-run setup to continue from Step 6

### Codex CLI setup

For a fresh Codex machine, run:

```bash
npm run codex:setup
```

This script:

- builds `apps/api/mcp-server/build/index.js`
- creates `~/.codex/config.toml` with a `khef` MCP entry if missing
- creates `~/.codex/AGENTS.md` if missing

Why `~/.codex/AGENTS.md` matters: the Khef UI only lists assistants that have at least one discovered global config file. On a clean machine, Codex often has neither `~/.codex/config.toml` nor `~/.codex/AGENTS.md`, so it does not appear in the Assistants page until one of those files exists.

The generated MCP entry points to:

```toml
[mcp_servers.khef]
command = "node"
args = ["<project-root>/apps/api/mcp-server/build/index.js"]
startup_timeout_sec = 15
tool_timeout_sec = 60

[mcp_servers.khef.env]
KHEF_API_URL = "http://localhost:3201"
```

After running the script:

- restart Codex so it reloads `~/.codex/config.toml`
- restart the khef API or trigger assistant config discovery in the UI
- verify `/mcp` in Codex shows the `khef` server

### Pulling updates

Run `npm run pull:sync` to pull and run the update steps selected by changed paths.
Command templates, agents, and output styles use `npm run commands:sync`, which
copies assistant files directly from this checkout and writes only changed
contents. Skill-only changes use `npm run skills:sync`. Both also reconcile
existing prompt-catalog records linked to those files, saving prior content as a
snapshot when it changes. Identical records are left untouched, and unrelated
local files are not imported. These steps require the configured database but
do not need the API running or regenerate project rules, knowledge, or glossary
files. Actual memory seed changes still use `db:seed:sync`.

If multiple assistant files share a catalog entry, their content and metadata
must agree. Divergent variants fail with their paths instead of replacing each
other; first run `npm run commands:sync` to install both assistants, then separate
the catalog entries if their sources are intentionally different. The single
assistant sync API returns an actionable 409 for this conflict. Failed pull syncs
retain their original change range per branch and retry on the next
`npm run pull:sync` on that branch, even when
Git is already up to date. To retry without pulling, use
`npm run pull:sync -- --retry-from <commit-before-update>`.

Preview the selected steps without pulling or running them with
`npm run pull:sync -- --plan-from <commit-before-update>`.

## Step 6: Start and verify API server

- Start API: `npm run dev:api`
- Wait for health check: retry `curl -sf http://localhost:$PORT/health` up to 10 times with 2s delay
- If healthy: report success
- If not: check logs, port conflicts, DB connection

## Step 7: Start and verify the UI 

- Start UI: `npm run dev:ui`
- Wait for UI to be available: retry `curl -sf http://localhost:$KHEF_UI_PORT` up to 10 times with 2s delay
- If healthy: report success and open dashboard URL
- If not: check logs, port conflicts, API connection
- Kill the background processes after verification

## Step 8: Advise user

Tell the user to run in separate terminals:
- Terminal 1: `npm run dev:api` (API server)
- Terminal 2: `npm run dev:ui` (UI server)
