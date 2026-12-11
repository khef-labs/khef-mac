# Team Space

Open a team and select **Team Space** beside **Board**. A space contains the
team's own collections and collections explicitly linked from projects or other
teams. Merely assigning a project to a team does not include that project's
memories in the space. Team lead assignment remains independent of collection
ownership and visibility.

## Homes and links

Every collection has exactly one home: a project or a team. Team Space's
**Create collection** dialog defaults to **This team**; choosing a project creates
the collection there and links it to the current team in one transaction.
Existing project collections retain their IDs, handles, ordering, hierarchy and
URLs. Memories retain their original project even when placed in another home.

**Link existing collection** adds an association without moving or copying the
collection. The picker identifies its home. **Unlink** removes only the current
team's direct association; the collection and memories remain at home and in any
other teams that link them. An owning team cannot unlink its own collection.
Deleting a team that owns collections returns an actionable conflict rather than
deleting those collections.

Collections keep the existing one-level hierarchy. A root link includes its
children. A direct child link includes only that child and survives removal of
the root link. An inherited child has no independent Unlink control. A child-only
link does not reveal the parent's name or siblings in search breadcrumbs.
Parents and children must share one home; the database enforces this under
concurrent writes, as well as scoped handle uniqueness and duplicate links.

The space groups owned collections first, then project homes and collections
shared by other teams. Collection details show their home and associated teams.
Opening a collection from a search preserves a return link to that search.
Project collection URLs stay `/projects/:projectId/collections/:collectionId`;
team-owned collection URLs are `/collections/:collectionId`.

## Search behavior

**Search Team Space** searches visible owned or linked collections and their
memories. A memory in multiple eligible collections appears once. Its breadcrumb
uses an eligible path, preferring an owned path when available. Hidden project
homes and hidden memory projects are excluded before ranking, counts and paths.
Project restrictions apply to the actual collection home and memory project;
they do not assign a team-owned collection to one of the team's projects.

Keyword is the default. Hybrid and semantic modes use the shared memory search
pipeline. Stronger evidence wins; within equal relevance rounded to six decimal
places, team ownership resolves ties. Exact identifier precedence remains ahead
of that tie rule. Linking a memory through more collections provides no ranking
bonus. Global memory ranking is unchanged.

Hybrid failures report degraded retrieval while retaining keyword results.
Semantic-only failure returns an error. Text search considers a bounded window
of 200 candidates per source; `total_count_is_exact: false` and the UI notice
distinguish that window from a complete count. `has_more` only promises a page
within the available window, so paging terminates even when the count is bounded.
Full HTTP(S) URLs use the stored URL-mention index, scoped to the same eligible
memories, with index completeness and source/body evidence preserved.

Global Search also shows a separate **Collections** group, with exact handles
and names first and deterministic home/ID ties. Its pagination is independent of
the memory results. Project filters restrict collection homes. Collection browse
and Team Space search also expose pagination.

## API and MCP

The existing project collection API remains available. The parallel owning-team
CRUD API is `/api/session-teams/:teamId/collections`, including the existing
membership, reorder and board operations.

Team associations use these endpoints:

| Method | Endpoint | Behavior |
| --- | --- | --- |
| GET | `/api/session-teams/:teamId/space` | List owned, direct and inherited collections; supports `q`, `limit` (1–100), `offset`. |
| POST | `/api/session-teams/:teamId/space/collections` | Create with `{name, handle, project_id?}`; optional project home is linked atomically. |
| POST | `/api/session-teams/:teamId/space/links` | Link `{collection_id}`; duplicate/owner links return 409. |
| DELETE | `/api/session-teams/:teamId/space/links/:collectionId` | Remove a direct link; owner is 409, inherited/missing is 404. |
| GET | `/api/search?q=…&team_id=…&mode=keyword` | Scoped memories/collections; supports project/project_ids, backends, limit and offset. |

`GET /api/collections` supports global collection lookup and pagination;
`GET /api/collections/:id` resolves a collection without guessing its home.
Responses include home metadata and the canonical UI URL. Team search confirms
scope in `meta.team_id`; new UI/MCP clients reject an old API response that omits
or mismatches it. If this occurs during development, restart the API and retry.

New MCP tools are `get_team_space`, `search_team_space`,
`link_team_collection` and `unlink_team_collection`. Existing collection tools
accept either `project_id` or `team_id` as the owning home. UUID operations may
omit both so the client resolves the home. `unified_search` accepts `team_id`,
`project_ids` and the Team Space mode. Rebuild and reload the MCP session after
updating its tool inventory.

## Migration and validation

Migration `20261210150000_team_space.sql` adds team homes, generated home keys,
hierarchy constraints and association tables. Existing compatible project data
is preserved in place. Rollback refuses to proceed while team-owned collections
or independent links exist; remove or deliberately migrate those artifacts first.
Do not drop them merely to force a rollback.

Run the isolated schema/route/ranking fixtures without resetting shared test data:

```sh
cd apps/api
npx vitest run --config vitest.team-space.config.mts
npx vitest run --config vitest.memory-recall.config.mts
npx vitest run --config vitest.url-mentions.config.mts
```

The frozen Team Space corpus covers stronger linked evidence, ownership ties,
duplicate and hidden paths, hierarchy inheritance, project restrictions and
URL scope. Its before file records the shared unscoped lexical baseline rather
than a nonexistent previous Team Space endpoint. The existing independent memory
golden evaluation remains unchanged. Additional checks cover constrained-pool
creation, migrated legacy routes, grid/board memory-project menus, picker
failure recovery, search pagination, stale APIs and narrow/keyboard UI behavior.
