# Comment history and Google Docs sync

Memory and plan pages load 20 parent threads initially and fetch the next page as
the reader approaches the end. **Load more comments** remains available for keyboard
users. Each thread initially includes at most 20 replies; **Load more replies**
retrieves additional reply pages. A page failure keeps the loaded comments and
offers retry. Counts in the heading cover the complete history. Resolved and
orphaned sections classify threads by their parent; all replies remain reachable
inside that section, including active replies to resolved parents.

Posting or replying retains the saved comment even when it lies outside the
loaded pages. A URL ending in `#comment-<full-comment-UUID>` loads its thread,
opens the relevant section and scrolls to the comment. Only loaded, valid anchors
are highlighted; loading another page adds its highlights. Ambiguous or missing
Google quotations stay visible as quotations with their highlight disabled.

## API compatibility

`GET /api/memories/:id/comments` and `GET /api/plans/:id/comments` keep their
existing row-based `limit`, `offset`, `order` and `status` behavior. The default
is 20 rows per page, with a maximum of 100. MCP `list_comments` continues to use
this contract; there is no total-history limit.

The UI opts into an additional contract using `view=threads`:

- Without other options: up to 20 parent threads and the first 20 replies of
  each. Rows are ordered by UUID ascending; UUIDv7 IDs sort by creation time at millisecond resolution, with UUID order breaking ties.
  This order and cursor do not depend on mutable comment timestamps or offsets.
- `after=<UUID>`: continue after that parent UUID.
- `parent_id=<UUID>`: page a single parent's replies, also using `after`.
- `target_id=<UUID>`: retrieve one thread, including a linked reply beyond its
  initial reply page, without advancing the normal cursor.

Responses include `comments` and nullable `next_cursor`. Parent pages also
include `total_count`, `open_count`, `resolved_threads`, `resolved_comments` and
`replies`, a map keyed by parent UUID with `total_count` and `next_cursor`.
The thread contract returns all statuses; status filtering remains part of the
legacy row contract. Thread buckets use the parent's status. Counts reflect the
database at request time; concurrent edits may change them between pages.

`GET /api/plans/:id?comments=false` avoids loading the full legacy comment array;
omitting the parameter preserves the old behavior. Memory detail endpoints already
omit comments unless `comments=true`. Live UI detail requests omit that option.
Historical snapshots remain explicit, read-only snapshots rather than live pages.

Bulk **Delete all resolved comments and their replies** acts across the entire
entity, including unloaded comments and any active replies attached to deleted
resolved parents.

## Google import and resync

Preview, import and resync fetch every Drive comment page with an explicit
`nextPageToken` field and page size 100. Embedded replies are the full reply list
according to the [Drive comment resource documentation](https://developers.google.com/workspace/drive/api/reference/rest/v3/comments).
A rejected page token restarts the scan once. Errors, unavailable access and
repeated tokens fail the operation rather than returning a partial or empty list.

Remote IDs map to stable Khef comment UUIDs, scoped to the local memory and source
document. Repeated sync updates the same rows and preserves local replies and
links. Deleting an imported comment locally removes its mapping; a later resync
can import that remote comment again. Content, resolution and anchor updates use the previous remote values as
a baseline; local changes take precedence. Remote comments absent from a scan are
retained because a paginated scan is not a consistent deletion snapshot. The
response reports `comments_retained` and the UI reports those retained comments. Deleted
Google records are excluded and their lost original content is not recoverable.

Only one resync per memory can run at once; a concurrent request returns HTTP 409
and can be retried after the current sync completes. At most four different
memories can sync simultaneously in an API process; additional requests return
HTTP 429 so sync owners leave database capacity for image/file helpers. Remote fetching and comment
reconciliation complete before the database transaction commits. A failed page,
ambiguous migration or oversized comment cannot commit partial memory changes.
Google comments or replies exceeding 5,000 characters cause an explicit HTTP 422
error; they are never silently truncated. Full source quotations are retained in
the identity mapping; displayed anchor excerpts retain the existing 500-character
limit.

### First resync of older imports

Older imports have no remote IDs. A single exact match of author, content and
parent can be adopted while keeping its local UUID. Adoption initializes its
status from Google before saving the first remote baseline; subsequent syncs
preserve local status changes. Truncated author names are
matched using the same historical formatting. Ambiguous matches and changed
legacy text require review; the HTTP 409 message lists the remote key and local
candidate UUIDs. No reconciliation is committed in that case.

After reviewing the candidates, retry `POST /api/memories/:id/sync-external` with
an explicit mapping in the JSON body:

```json
{
  "includeComments": true,
  "legacy_matches": {
    "comment/GOOGLE_COMMENT_ID": "FULL_LOCAL_COMMENT_UUID",
    "GOOGLE_COMMENT_ID/reply/GOOGLE_REPLY_ID": "FULL_LOCAL_REPLY_UUID",
    "comment/CONFIRMED_NEW_GOOGLE_COMMENT_ID": "new"
  }
}
```

The `new` value explicitly authorizes a new row when older unmatched imports
would otherwise make that choice uncertain. Mappings must refer to an unmapped
comment in the same memory and under the correct parent. Existing ambiguous rows
are retained; this operation never deletes them to guess ownership.

### Repairing status baselines from the earlier adoption bug

An earlier version recorded Google's status when adopting a legacy comment but
left the local status unchanged. For example, an active legacy parent could keep
appearing active even though Google was resolved. Once saved, that mismatch looks
exactly like a deliberate local reopen, so ordinary sync conservatively preserves
it.

After reviewing the affected memory, send `POST /api/memories/:id/sync-external`
with `{ "prefer_remote_status": true }` to explicitly use Google's statuses for
returned comments and replies during that sync. Local content and anchor conflict
handling still apply. This option overrides intentional local status changes too;
use it only when Google should be authoritative. The default remains false.
