# Memory search contracts

Global, project-scoped, and unified memory search share the lexical builders in
`apps/api/src/utils/memory-search-sql.ts`. Exact normalized handles and UUIDs
retain their precedence and skip semantic work where applicable. Explicit date
and title sorts remain explicit sorts, including after lexical fallback.

## Offline recall

Strict full-text retrieval runs first. A single weak strict hit retains the
existing prefix fallback. Queries with fewer than eight strict hits can also add
technical concept candidates when they have both literal distinctive terms and
a recognized concept neighborhood. This includes multiple superficial strict
hits, which previously suppressed expansion. Unified search uses the same rule.

`memory-search-concepts.ts` documents the small offline vocabulary: network
address/SSRF guard concepts, authorization/credential expiry, and mutex/deadline
terms. These are additional candidate neighborhoods, not a claim that every term
is interchangeable. No embedding or model call is needed. Unknown distinctive
terms remain literal anchors; candidates must cover the anchor and at least one
independent concept. Variants in the same neighborhood count once. Anchor evidence
in the title adds weight; existing authority modifiers still apply.

Anchor IDs come from separate indexable parent-content, title, chunk, and tag
predicates. Chunk evidence covers content beyond the parent's truncated vector;
all-field search can use tag anchors, while content-only search ignores tags.
The title/tag expression indexes are installed by migration
`20261209160000_index_memory_recall_anchors.sql`. Coverage is materialized once,
and the already-resolved weak strict IDs bound the strict branches of the extra
pass, avoiding a repeat of broad identifier scans.

The extra pass accepts at most six distinct non-noise query words, emits one
candidate source, and retains at most 200 candidates independent of page size.
Strict hits remain in the same countable result universe. Scope, type, status,
tags, hidden-project exclusions, and other eligibility filters apply before the
candidate limit. A stable identifier orders equal candidate scores.
Candidate selection applies the requested date/title sort or relevance recency
ties before its limit, so a later outer sort cannot lose the newest tied rows.
Metadata reports `lexical_candidate_limit`; a count reaching that limit is reported as
inexact rather than claiming an exhaustive expanded corpus count. Pagination
uses the same candidate universe on every request.

Quotes and boolean OR disable relaxation, preserving strict parser semantics.
Simple negative words, including normalized `NOT word`, are excluded from every
fallback branch, including tag evidence in all-field mode. Content-only mode
does not exclude a row because of a tag it did not search. Complex negative syntax
is left to strict search. Tags-only search does not use text relaxation. The neighborhood vocabulary is intentionally
limited; this cannot replace semantic retrieval for arbitrary paraphrases.

## Degraded hybrid retrieval

`search_meta` contains `requested_mode`, `executed_mode`, `degraded`, and bounded
failure fields when applicable. Unified search places the memory metadata under
`meta.memory_search_meta`. Hybrid timeouts/unavailability retain lexical results;
semantic-only requests still return 503 instead of an empty success.

`failure_stage` is `embedding`, `index`, or `unknown`. The adapter separates the
collection's embedding and index calls when that interface is available, and
captures the active stage when a deadline expires. Legacy combined sources that
cannot identify their stage report `unknown`. Collection resolution and index
eligibility work are part of the index stage. The unified shared embedding also
has a deadline and reports its failure as hybrid degradation, not a successful
keyword-only request. Raw infrastructure error messages are not needed in this
metadata. MCP text output includes a short degradation notice.

After shared embedding failure, vector-only source/commit/doc work is skipped
instead of retrying embedding in each backend. Session full-text retrieval still
runs. After a successful shared embedding, separate vector-backend deadlines keep
a stalled index from holding usable memory or session full-text groups hostage.

The deadline bounds response waiting; it does not cancel an already-running
embedding/index request. Programming and SQL defects in the semantic adapter
still propagate rather than being disguised as an unavailable backend.

## Recency

An unquoted explicit phrase such as `created recently` or `created lately` is
treated as intent rather than a required content phrase. Relevance remains first;
creation time breaks equal relevance scores, followed by update time and UUID.
Ordinary searches retain their update-time tie-break. Fusion also uses creation
time only to break equal fused scores for explicit recency intent. Explicit date
sorts keep their requested direction.

## Verification

The isolated PostgreSQL/Fastify recall fixture owns its schema and mocks semantic
work; it does not reset public or production data. It covers component anchors,
independent paraphrases, strict-hit counts, timeout stages, filters, syntax,
identifiers, candidate limits, recency, and stable paging. Before/after measurement
artifacts go under `shadow/`. Fixture timings describe this synthetic corpus,
not production latency or live embedding quality.
The fixture also captures full strict-only and expanded SQL plans against 10,000
unrelated rows with the same indexes/filters. The expanded SQL is an additional
pass after strict retrieval, not the whole HTTP request; its artifact also records
the complete request duration. This verifies GIN anchor usage without forcing
the planner to disable sequential scans.
