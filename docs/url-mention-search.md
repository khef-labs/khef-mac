# Find stored URL mentions

Paste a complete `http://` or `https://` URL into Search and press Enter. URL
lookup shows matching sessions and memories across the selected projects. Each
physical session appears once; its mention links open the corresponding passage,
including repeated links in the same message and stored tool messages.

The result labels distinguish **Mentioned in session**, **Mentioned in memory**,
and **Source of memory**. A memory can have both memory labels. The existing
memory **External URL** filter continues to mean source metadata; it does not
search body mentions. With that filter present, Search keeps its existing memory
search behavior. Ordinary text queries also keep their existing search path.

## Comparison and navigation

Lookup is offline: it searches stored text, without visiting the URL or requesting
an embedding. It compares entire extracted URLs, never substrings. Host/protocol
case and default ports follow the standard URL parser; ordinary paths remain
case-sensitive and meaningful query strings and fragments remain distinct.
Markdown destinations, autolinks, balanced parentheses and plain prose links are
supported. Trailing sentence punctuation is removed from plain prose links;
explicit Markdown destinations retain it.

Validated `docs.google.com` document, spreadsheet, presentation, form and drawing
paths use their document kind and ID to match supported edit/view/preview/copy
and sharing variants. Lookalike hosts, export paths and unrelated `/edit` paths
are not normalized this way. Owners containing the exact pasted link rank before
equivalent Google links, followed by update date and a deterministic ID tie.

Session links carry the stored chunk UUID, UTF-16 occurrence offset and SHA256
chunk revision. The session page verifies that revision before focusing the
rendered link. Changed or replaced chunks ask for a fresh lookup rather than
highlighting a prefix in a different URL. Verification requires browser Web
Crypto, available on localhost or HTTPS.

## API and MCP

`GET /api/search?q=<encoded-url>&backends=sessions,memories&limit=20&offset=0`
uses URL mode for a complete HTTP(S) query. `project` accepts a handle or UUID;
`project_ids` accepts comma-separated UUIDs. `exclude_session_id` applies to
sessions. Hidden projects are excluded before counts and paging. Other requested
backends return empty groups in URL mode; they do not initiate vector work.

The response has `meta.mode: "url"`, per-backend `meta.totals`, and
`meta.indexing_pending`. Result rows contain evidence labels and individual
`mentions` with bounded excerpts and navigable `href` values. Paging counts
owners, not occurrences. Counts and result rows share one database snapshot.
The `unified_search` MCP tool forwards backend and URL paging options and prints
full Khef passage links. Rebuild/reload MCP to pick up the new tool schema.

## Index lifecycle and historical backfill

Migration `20261210100000_url_mentions.sql` creates source documents,
occurrences and registration state. Triggers invalidate old occurrences and mark
revisions dirty in the same transaction as a source write. Deletes cascade.
Memory body, chunk and source-metadata documents remain separate. Mirrored
chunks are suppressed in favor of the full body, preventing duplicate evidence
or a clipped chunk edge inventing a shorter URL. Known projections stay
projections across body edits until the chunk itself changes; genuinely
chunk-only text remains searchable.
Migration `20261210101000_url_projection_provenance.sql` classifies projections
at chunk-write and parent-change time, including changes before the first drain
or before historical registration. It cannot infer a relationship already lost
before these triggers existed.
Migration `20261210102000_url_index_version.sql` versions publication separately
from source revisions. It requeues earlier draft checkpoints, including those
marked clean by an older running worker. Old workers cannot publish version 1;
lookups report those rows as pending until the current worker repairs them.

The API worker drains registration and dirty documents in bounded batches every
five seconds. A lookup also advances one batch. Historical registration is
conflict-safe and skips locked source rows, but a separate committed-row check
keeps registration incomplete while any missing source remains. Once complete,
normal lookups skip historical scans. Dirty rows or incomplete registration keep
`indexing_pending` true, including when no missing source has a dirty row yet.
Empty pending results are not a definitive absence claim.

To finish historical indexing independently of searches, from
the repository’s `apps/api` directory run:

```sh
npm run url-mentions:backfill
```

The CLI loads the expanded API environment, cooperates with the API worker via a
transactional advisory lock and exits only when registration and dirty work are
drained. Repeating it is safe. No URL content or embeddings are fetched.

Validation uses `npx vitest run --config vitest.url-mentions.config.mts` from the
API directory, isolated PostgreSQL schemas, MCP formatting tests, and
`apps/ui/tests/url-mention-search.spec.ts` browser fixtures. Browser fixtures
exercise real rendering with synthetic API data; they do not modify Chrome tabs.
