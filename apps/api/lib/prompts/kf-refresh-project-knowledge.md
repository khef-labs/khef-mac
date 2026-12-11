---
name: kf-refresh-project-knowledge
description: Load relevant project knowledge from Khef and repair missing or outdated memories using verified project evidence.
---

# Refresh Project Knowledge

Load useful operational knowledge, check it against current evidence, and persist
corrections and missing knowledge in Khef during this invocation. Reporting a gap
alone does not complete the refresh.

## When to Use

- Starting a new session on a project you've explored before
- After `initialize_session` when you need deeper operational context
- When you're about to run commands but want to check what's already documented

## Instructions

Start with compact search results and relevant briefs. Fetch the matching memories
by handle or ID, including `project-commands` and `ctx-project-structure` when
needed. Check for an existing equivalent before deciding a memory is missing.
Reserve `get_project_knowledge(project_handle: "<project>")` for an explicitly
requested whole-project review; it returns full references, including knowledge
excluded from disk sync. A memory absent from disk or the initial search results
is not necessarily absent from Khef.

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

## Repair Missing or Outdated Knowledge

When you find a gap or contradiction, investigate and write the correction now.
Do not stop at "this is stale," recommend another exploration, ask whether to
save it, or leave verified missing memories for a future session. This command
authorizes creating and updating relevant project knowledge.

1. **Verify the replacement facts.** Inspect current manifests, scripts, configs,
   migrations, source, or applicable read-only schema tools. Record actual command
   strings and their working directories. Do not guess missing details or run
   destructive commands merely to document them. Keep secrets out of memories.
2. **Persist the result with the appropriate upsert:**
   - `set_project_commands(project_handle, content)` creates or updates the single
     `project-commands` memory. Read its full current content and merge changes;
     this call replaces the content, so preserve other valid command sections.
   - `set_project_context(project_handle, handle, title, content)` creates or
     updates architecture, setup, schema, and structure references. For example,
     use handle `project-structure` for `ctx-project-structure`, or `db-schema`
     for `ctx-db-schema` when a database applies. Pass the handle without `ctx-`.
   - `set_project_pattern(project_handle, handle, title, content)` creates or
     updates reusable workflows; pass the handle without `pattern-`.
   Read the live tool schemas for exact arguments. Preserve existing handles and
   useful content instead of creating duplicates. For a seeded memory, edit its
   canonical Markdown seed and run the project's seed sync rather than changing
   only the database.
3. **Fill relevant missing foundations.** If commands, project structure, or an
   applicable database reference are missing, inspect enough evidence to create
   them. Keep the work scoped to the requested project or service. If a broader
   exploration is needed, perform the relevant discovery within this invocation
   rather than handing the missing work back to the user.
4. **Keep related knowledge consistent.** Update a companion brief when its full
   reference changes, and add new service references to the repo-level index.
   Store durable operational knowledge; omit incident chatter and temporary state.
5. **Verify persistence.** Check each write result and read back the changed
   memory or section. A failed write remains unfinished. If evidence or a tool is
   unavailable, repair independent items and report the specific remaining gap
   without claiming it was fixed.

Finish with a concise list of memories created or updated and their complete Khef
UI URLs. If no changes were needed, say what was checked. Separate verified
repairs from anything still unresolved; do not report proposed writes as saved.

## Tips

- Commands should include the actual command string, not just descriptions
- If a command fails, check if the knowledge needs updating
- Cross-reference with `initialize_session` todos for current work context
