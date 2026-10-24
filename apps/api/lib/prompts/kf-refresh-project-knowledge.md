---
name: kf-refresh-project-knowledge
description: Refresh operational project knowledge from Khef before starting project work.
---

# Refresh Project Knowledge

Load operational knowledge from previous explorations to get up to speed quickly on a known project.

## When to Use

- Starting a new session on a project you've explored before
- After `initialize_session` when you need deeper operational context
- When you're about to run commands but want to check what's already documented

## Instructions

**IMPORTANT:**
- Use `get_project_knowledge` directly - this is a dedicated tool for loading project knowledge.

```
get_project_knowledge(project_handle: "my-project")
```

The tool accepts the project handle directly.

This single call returns everything in one request:
- `commands` - All project commands (dev, test, db, deploy, etc.)
- `context[]` - Architecture, DB schema, log locations, env setup
- `patterns[]` - Workflows and "how to" guides

## Reading What Comes Back

Two shapes in the result mean the knowledge is layered — read them correctly
rather than assuming you have the whole picture.

### Briefs point at longer memories

A memory whose handle ends in `-brief` is a **pointer**, not the full account.
Its "Read the full memory when" list names the situations where the long version
has what you need; the long version is not auto-imported, so it will not appear
in your context until you fetch it:

```
get_memory_by_handle(handle: "<handle-without-brief>", project_id: "<project>")
```

Fetch it when your task matches one of those triggers. Do not fetch it
speculatively — the brief exists precisely so the long one stays out of context
until it earns a place there.

If you find yourself fetching the same long memory in most sessions, the split
is wrong: promote the detail you keep needing into the brief.

### Multi-service repos split knowledge per service

In a repo holding several deployable units, knowledge is stored at two levels:
repo-wide (`project-commands`, `ctx-project-structure`) and per-service
(`ctx-<service>-commands`, `ctx-<service>-db-schema`, ...). A project has only
one commands memory, so `project-commands` holds the repo-wide entries and an
index of the per-service handles.

Load the repo-level set plus **only the service you are working in**. If the
per-service memories carry `sync_to_claude: false` they will not be in your
auto-imported context at all — fetch the one you need by handle:

```
get_memory_by_handle(handle: "ctx-<service>-commands", project_id: "<project>")
```

A command from the wrong service is worse than no command, so confirm which unit
you are in (the nearest manifest to your working directory) before running
anything.

## After Loading

**Check for required items:**
- `commands` exists? If null, run `/explore_project`
- `context[]` includes `db-schema`? If missing and project has a DB, run `/explore_project`
- `context[]` includes `project-structure`? If missing, run `/explore_project`

**Then:**
- Reference these when running commands (don't re-discover what's documented)
- If you find new commands or info changes, use `set_project_commands` or `set_project_context` to update
- If knowledge seems stale or incomplete, run `/explore_project` to refresh
- If you substantially rewrite a memory that has a `-brief` companion, update the
  brief in the same pass. Briefs do not track their source, and since the long
  version is not auto-imported, a stale brief is the only thing future sessions
  will see

## Tips

- Commands should include the actual command string, not just descriptions
- If a command fails, check if the knowledge needs updating
- Cross-reference with `initialize_session` todos for current work context
