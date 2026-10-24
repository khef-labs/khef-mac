---
name: kf-explore-project
description: Explore a project's structure and persist useful operational knowledge in Khef.
---

# Explore Project

Discover and document operational knowledge about a project. Scan configs, scripts, schemas, and structure to build a knowledge base that persists across sessions and prevents re-exploration.

## When to Use

- First time working with a project
- Project has changed significantly (new scripts, DB changes, restructure)
- Knowledge from `/refresh_project_knowledge` seems stale or incomplete

## Instructions

### 1. Ensure Project Exists

Before anything else, verify the khef project exists. If `get_project_knowledge` or `initialize_session` returns a "not found" error, create the project with its **path** set to the current working directory:

```
create_project(
  name: "<project-name>",
  description: "Brief description of what the project is",
  path: "/absolute/path/to/project/root"
)
```

The `path` should be the project's root directory on disk (e.g., the directory containing `package.json`, `Cargo.toml`, etc.). This enables session tracking, source code indexing, and file-based features.

### 2. Load Existing Knowledge

Check what's already documented:

```
get_project_knowledge(project_handle: "<project>")
```

This returns any previously stored commands, context, and patterns. Use this as your baseline - you'll compare against it and update what's changed. If something is already documented, avoid re-exploring it unless it has changed.

### 3. Search Khef for Code Context

Before exploring the filesystem directly, use `unified_search` to query all khef backends in parallel. Then use individual tools for targeted follow-ups.

**Broad discovery** — searches memories, source code, commits, sessions, docs, and slack in one call:

```
unified_search(q="project structure entry point", project="<project>")
unified_search(q="database schema migration", project="<project>")
```

**Targeted follow-ups** — when you need specific filters:

```
search_memories(q="route handler", project_handle="<project>", type="pattern")
search_sessions(q="project setup", session_id="<specific-session>")
```

**Tips:**
- Use `unified_search` *before* using `ls`, `find`, `cat`, or other filesystem tools
- `unified_search` handles verbose queries via auto-splitting — no need to manually shorten
- `unified_search` always queries every backend — there is no way to select a subset. To search just one, call that tool directly (`search_memories`, `search_source_code`, ...)
- Use individual tools only when you need type/tag/status/session_id/language filters

### 4. Identify Project Type

Understand what kind of project this is:

```
# Check root directory for indicators
ls -la
# Look for: package.json, Cargo.toml, go.mod, pyproject.toml, Makefile, docker-compose.yml, etc.
```

### 5. Decide the Scope: One Service or Several

Before capturing anything, work out whether this repo holds **one** deployable
unit or **several**. A monorepo of microservices documented as a single blob
produces knowledge nobody can act on — an agent working in `services/billing`
has to read past the other nine services to find its own test command.

**Signals that a repo is multi-service:**

| Signal | Example |
|---|---|
| Workspace config listing sibling packages | `workspaces` in `package.json`, `pnpm-workspace.yaml`, `turbo.json`, `nx.json`, `lerna.json` |
| A directory of independently deployable units | `services/`, `apps/`, `cmd/`, `packages/` where children have their own entry points |
| Per-child manifests | each child has its own `package.json`, `go.mod`, `Dockerfile`, `pyproject.toml` |
| Per-child deploy or CI config | one workflow or Helm chart per service |
| Multiple compose services with distinct builds | `docker-compose.yml` with separate `build:` contexts |

A shared library or a UI-plus-API split is **not** automatically multi-service.
The test is whether someone would work in one unit without needing the others.
Two or three units that always ship together belong in one set of memories.

**When the repo is single-service**, keep the flat handles below
(`project-commands`, `ctx-db-schema`, ...) and skip the rest of this step.

**When the repo is multi-service**, capture per-service memories *in addition
to* a thin repo-level set:

| Level | Handle shape | Holds |
|---|---|---|
| Repo | `project-commands`, `ctx-project-structure` | Bootstrap, the service inventory, what applies everywhere |
| Service | `ctx-<service>-commands`, `ctx-<service>-db-schema`, `pattern-<service>-testing-workflow` | Everything true of that service alone |

**A project has exactly one commands memory.** `set_project_commands` takes no
handle — it always writes `project-commands`. So per-service command lists are
**context** memories (`ctx-<service>-commands`), and the single commands memory
carries the repo-wide entries plus an index pointing at them:

```
set_project_commands(project_handle: "<project>", content: "## Repo-wide\n\n- `npm run bootstrap` - install all workspaces\n\n## Per-service commands\n\n- Billing: `ctx-billing-commands`\n- Checkout: `ctx-checkout-commands`\n- Search: `ctx-search-commands`")

set_project_context(project_handle: "<project>", handle: "billing-commands", title: "Billing service commands", content: "Run from `services/billing`.\n\n- `npm run dev` - ...")
set_project_context(project_handle: "<project>", handle: "billing-db-schema", title: "Billing service database schema", content: "...")
set_project_pattern(project_handle: "<project>", handle: "billing-testing-workflow", title: "Billing service testing workflow", content: "...")
```

The knowledge endpoints force a `ctx-` prefix on context and `pattern-` on
patterns, so a requested handle of `billing-db-schema` is stored as
`ctx-billing-db-schema`. Write the unprefixed form in the call and expect the
prefix in the result.

Rules for the split:

- **Only split where the services genuinely differ.** If every service runs
  `make test` the same way, that is one repo-level pattern, not nine copies.
  Duplicating identical content across services is worse than not splitting.
- **Name the service in the title, not only the handle.** Search results and the
  knowledge index show titles.
- **The repo-level memory must list the services** and point at their handles.
  That inventory is how an agent discovers the per-service set exists.
- **Record what is shared** — a common base image, a shared auth library, one
  CI pipeline — at the repo level, once.
- Set `sync_to_claude: false` on per-service memories when the repo has enough
  services that auto-importing them all would bloat every session's context.
  They stay searchable; they just do not ride along by default.

### 6. Discover Commands

Find runnable commands based on project type:

| Indicator | Where to Look |
|-----------|---------------|
| `package.json` | `scripts` section |
| `Makefile` / `justfile` | Make/just targets |
| `docker-compose.yml` | Service commands |
| `scripts/` directory | Shell scripts, Node scripts |
| `.github/workflows/` | CI commands |
| `pyproject.toml` | Poetry/PDM scripts |

**Compare with existing knowledge and update if changed:**
```
set_project_commands(
  project_handle: "<project>",
  content: "## Development\n\n- `npm run dev` - Start dev server (port 3100, hot reload)\n- `npm run build` - Build for production\n\n## Database\n\n- `npm run db:up` - Start dev database\n- `npm run db:migrate` - Run migrations\n- `npm run db:seed` - Seed test data\n\n## Testing\n\n- `npm test` - Run tests (watch mode)\n- `npm run test:db:up` - Start test database\n\n## Other\n\n- `npm run lint` - Run linter\n- `npm run typecheck` - Check types"
)
```

### 7. Discover Database Info

**Always check for database usage** - look for these indicators:
- `.env` or config with `DATABASE_URL`, `DB_HOST`, connection strings
- `docker-compose.yml` with postgres, mysql, mongo services
- Migration directories (`db/migrate/`, `migrations/`, `prisma/`)
- ORM config files (`prisma/schema.prisma`, `drizzle.config.ts`, `knexfile.js`)

**How to discover schema:**

| Method | Command/Location |
|--------|------------------|
| Migration files | Read `db/migrate/migrations/*.sql` or equivalent |
| Prisma | Read `prisma/schema.prisma` |
| Running DB | `psql -c "\dt"` or check docker logs |
| TypeORM/Drizzle | Check entity/schema files in `src/` |

**What to document:**
- Database type and port (e.g., PostgreSQL on 5432)
- Key tables and their purpose
- Important relationships (foreign keys)
- Any views or custom functions

**Store or update as context** (even if exists - schemas change):
```
set_project_context(
  project_handle: "<project>",
  handle: "db-schema",
  title: "Database schema overview",
  content: "PostgreSQL on port 5432...\n\nKey tables:\n- users - User accounts\n- projects - Project containers\n- memories - Core memory storage\n..."
)
```

### 8. Discover Project Structure

Document important paths and their purposes:

- Source code entry points
- Config file locations
- Log directories
- Test directories
- Build output locations

```
set_project_context(
  project_handle: "<project>",
  handle: "project-structure",
  title: "Project structure",
  content: "## Key Directories\n\n- `src/` - Source code\n- `src/routes/` - API endpoints\n- `logs/` - Application logs\n..."
)
```

### 9. Examine Commit History and Contributors

Analyze the project's git log to understand conventions and team composition.

**Commit message conventions:**

```bash
# Sample recent commits to identify patterns
git log --oneline -30
# Look for prefixes (feat:, fix:, chore:), scope tags, ticket refs, etc.
git log --format="%s" -50 | head -50
```

Based on observed patterns, create an assistant-rule memory documenting the project's commit convention:

```
create_memory(
  project_id: "<project>",
  handle: "commit-conventions",
  title: "Commit message conventions",
  type: "assistant-rule",
  tags: ["git", "conventions"],
  content: "# Commit Message Convention\n\n## Format\n- <describe observed format>\n- <prefix/scope style if any>\n- <ticket reference pattern if any>\n\n## Examples\n- `feat(auth): add OAuth2 flow (#123)`\n- `fix: resolve null pointer in checkout`\n\n## Notes\n- <any project-specific rules observed>"
)
```

**Contributors:**

```bash
# List all contributors with commit counts
git shortlog -sne --all
```

Store contributors in project knowledge:

```
set_project_context(
  project_handle: "<project>",
  handle: "contributors",
  title: "Project contributors",
  content: "## Contributors\n\n| Author | Commits | Email |\n|--------|---------|-------|\n| Jane Doe | 342 | jane@example.com |\n| ..."
)
```

### 10. Research Project History via Connected Services

If MCP connectors for external services are available, use them to gather additional project context. Check which connectors are accessible and query relevant ones.

**Slack** (if `search_slack` / `ingest_slack` tools are available):
- Search for project-related channels and discussions
- Look for design decisions, incident discussions, onboarding threads
- `search_slack(q="<project-name> architecture")`, `search_slack(q="<project-name> deploy")`

**Glean** (if Glean MCP tools are available):
- Search for internal documentation, wikis, and design docs about the project
- Look for onboarding guides, architecture overviews, and runbooks

**Atlassian** (if Jira/Confluence MCP tools are available):
- Search Jira for the project's board, epics, and recent sprints
- Search Confluence for design docs, ADRs, and retrospectives
- Look for deployment runbooks and incident postmortems

Store any significant findings as context or reference memories:

```
set_project_context(
  project_handle: "<project>",
  handle: "external-docs",
  title: "External documentation and resources",
  content: "## Slack Channels\n- #project-name - Main dev channel\n- #project-name-incidents - Incident response\n\n## Confluence\n- Architecture Overview: <link>\n- Deployment Runbook: <link>\n\n## Jira\n- Board: <link>\n- Current sprint: ..."
)
```

**Tip:** Not all connectors will be available in every environment. Check tool availability first and skip gracefully if a connector isn't present.

### 11. Discover Environment Setup

- Required environment variables
- Dependencies and how to install
- Local vs CI differences
- Test environment differences (e.g., test DB, mocks, feature flags)

### 12. Document Workflows (Be Explicit)

If you discover common multi-step workflows, store as patterns. These are the most important items to prevent assistants from re-exploring each session. Capture *exact steps*, prerequisites, and where to look for failures.

```
set_project_pattern(
  project_handle: "<project>",
  handle: "testing-workflow",
  title: "Running tests workflow",
  content: "1. Ensure test DB is up: `npm run test:db:up`\n2. Run tests: `npm test`\n3. For specific file: `npm test -- path/to/test.ts`"
)

set_project_pattern(
  project_handle: "<project>",
  handle: "testing-strategy",
  title: "Testing strategy",
  content: "- Unit tests: run with `npm run test:unit` (fast, no DB)\n- Integration tests: run with `npm run test:integration` (requires test DB)\n- CI: runs `npm run test` and `npm run lint`\n- Common failures: see `tests/setup.ts` and `tests/global-setup.ts`"
)
```

### 13. Condense Long Memories into Briefs

Knowledge memories are auto-imported into `KF-PROJECT-KNOWLEDGE.md` and ride
along in every future session's context. A 20,000-character architecture
document costs that much context in every session, forever, to answer a question
that comes up once a month.

**After writing knowledge, check what you produced:**

```
find_long_knowledge_memories(project_handle: "<project>")
```

Each row shows the size plus the three facts that decide what to do with it:
whether it is **seed-backed** (edit the seed file, never the API), whether a
**brief already exists**, and whether it still **auto-imports** into every
session. Pass `min_length` to use a threshold other than 8,000. The project
memory list in the UI has a size filter for the same job.

For each memory over **8,000 characters**, write a companion brief and take the
long version out of the auto-import. The threshold matches the
`condense-knowledge` kdag job (`CONDENSE_THRESHOLD` in
`apps/ui/src/lib/memorySize.ts`) — memory cards flag memories at or above it.

**The brief is a pointer, not a summary.** It answers "do I need to open the
long one?" in as few characters as possible. Structure:

1. **One paragraph** of what the thing is and how it works at a high level.
2. **A "Load-bearing specifics" table** — the exact file paths, handles,
   endpoints, constants, and port numbers an agent would otherwise open the long
   version to find. This is the part that earns the brief its keep.
3. **A "Read the full memory when" list** — concrete situations, each naming what
   the long version has that the brief does not. Write triggers ("update returns
   400 No new session content"), not topics ("more detail on updates").
4. **A link to the full version**: `` `<handle>` — http://localhost:5174/memories/<id> ``

**Then wire it up:**

```
set_project_context(project_handle: "<project>", handle: "<original>-brief", title: "<Original title> (brief)", content: "...")
create_relation(source_memory_id: "<brief-id>", target_memory_id: "<original-id>", relation_type: "references")
update_memory(memory_id: "<original-id>", metadata: { sync_to_claude: false })
```

Order matters: write the brief, link it, *then* flip the original out of sync.
Never hide a long memory before its replacement exists and is verified.

**Constraints:**

- **Handle:** `<original-handle>-brief`. The knowledge endpoints force a `ctx-`
  or `pattern-` prefix, so `ctx-db-schema` becomes `ctx-db-schema-brief`.
- **Length:** at most 25% of the source, floor 3,000 characters. A brief that is
  most of the original saves nothing.
- **Never condense a seed-backed memory** — anything with a file under
  `apps/api/db/seed/memories/`. The next `db:seed:sync` reverts the change. Edit
  the seed file instead.
- **The long version stays.** It remains searchable and reachable by handle; it
  just stops being auto-imported.

**Prefer the job for bulk work.** For more than two or three memories, run the
`condense-knowledge` kdag job instead — it does all of the above, in the right
order, with verification at each step:

```
create_kdag_job(definition_key: "condense-knowledge", inputs: { project_handle: "<project>" })
```

**The staleness caveat:** a brief does not track its source. If the long memory
is later rewritten, the brief silently goes stale — and since the long version is
no longer auto-imported, the stale brief is the only thing an agent sees. When
you substantially change a memory that has a brief, update the brief in the same
pass.

## What to Capture

### Required (always create or verify not applicable)

These must be created for every project. If one doesn't apply, explicitly note why.

| Item | Handle | What to Document |
|------|--------|------------------|
| **Commands** | `project-commands` | All runnable scripts grouped by category (dev, test, db, deploy) |
| **DB Schema** | `db-schema` | Database type, tables, relationships. If no DB, note "No database" |
| **Project Structure** | `project-structure` | Key directories, entry points, config locations. In a multi-service repo, also the service inventory and where each one's memories live |
| **Per-service knowledge** | `ctx-<service>-commands`, `ctx-<service>-*`, `pattern-<service>-*` | Multi-service repos only: separate context/patterns per service wherever they genuinely differ, with `project-commands` indexing them. Note "single service" if not applicable |
| **Briefs for long memories** | `<handle>-brief` | Every knowledge memory over 8,000 chars has a brief, is linked by a `references` relation, and has `sync_to_claude: false` on the long version |

### Strongly Recommended (to avoid re-exploration)

These should be captured for most projects. If not applicable, explicitly note why.

| Item | Handle | What to Document |
|------|--------|------------------|
| **Commit Conventions** | `commit-conventions` | Observed commit message format, prefixes, scope tags, ticket refs (assistant-rule) |
| **Contributors** | `contributors` | All contributors with commit counts and emails (context) |
| **Testing Workflow** | `testing-workflow` | Exact steps to run tests locally, including prerequisites (DB, services, env vars) |
| **Testing Strategy** | `testing-strategy` | What’s covered by unit vs integration vs e2e, where tests live, and how CI runs them |

### Recommended (create if discovered)

**Context** - store via `set_project_context`:
- `log-locations` - Log file locations and how to tail them
- `env-setup` - Environment variables and their purpose
- `api-endpoints` - API endpoints summary
- `docker-services` - Container names, ports, connection strings

**Patterns** - store via `set_project_pattern`:
- `testing-workflow` - How to run the full test suite
- `testing-strategy` - Unit vs integration vs e2e coverage and CI flow
- `local-setup` - How to set up local development
- `debugging` - How to debug common issues
- `deployment` - How to deploy changes

**External sources** (if MCP connectors available):
- `external-docs` - Links to Slack channels, Confluence pages, Jira boards, Glean results

## After Exploration

1. **Verify required items exist and are up to date:**
   - `project-commands` - Created or updated?
   - `db-schema` - Created, or noted "No database"?
   - `project-structure` - Created or updated?
2. **Verify strongly recommended items:**
   - `commit-conventions` - Assistant-rule created from observed git log patterns?
   - `contributors` - Context created with contributor list?
   - `testing-workflow` - Created or updated?
   - `testing-strategy` - Created or updated?
3. **Verify scope and size handling:**
   - Multi-service repo? Per-service memories created where the services differ, and the repo-level memory lists them?
   - Any knowledge memory over 8,000 chars? Brief written, related, and the long version flipped to `sync_to_claude: false`?
   - No seed-backed memory was condensed?
4. **Check external sources** (if connectors available):
   - Searched Slack, Glean, Atlassian for project history?
   - `external-docs` context created if findings were relevant?
5. Verify commands work by running a few key ones
6. **Sync knowledge and rules to disk** so future sessions pick up the new knowledge immediately:
   ```
   seed_and_sync(project_handle: "<project>")
   ```
   This syncs rules and project knowledge to `KF-RULES.md` and `KF-PROJECT-KNOWLEDGE.md` files that Claude Code loads at session start.
7. Report what was added/updated to the user

## Tips

- **Compare before updating** - Don't blindly overwrite; check existing knowledge first
- Be thorough but not exhaustive - focus on frequently-used commands
- Include actual command strings, not just descriptions
- Note any gotchas or prerequisites for commands
- If a command requires specific env vars or setup, document that
