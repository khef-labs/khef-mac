/**
 * SQL fragments computing whether a memory is auto-imported into an assistant's
 * on-disk context files. These mirror the predicates the sync routes actually
 * use, so a badge in the UI never disagrees with what `db:seed:sync` writes.
 *
 * Claude (apps/api/src/routes/rules.ts, project-knowledge.ts):
 *   - Types: assistant-rule, commands, context, pattern
 *   - Opt-out: sync_to_claude metadata defaults to 'true'
 *   - Deprecated status is excluded
 *
 * Codex (apps/api/src/routes/rules.ts):
 *   - Types: assistant-rule only
 *   - Opt-in: sync_to_codex metadata defaults to 'false'
 *   - Deprecated status is excluded
 *
 * Both fragments are static SQL (no user input) and reference the aliases
 * `m` (memories), `mt` (memory_types) and `mts` (memory_type_statuses), so the
 * caller's query must join those three.
 */

const metadataValue = (field: string, alias: string) => `(
  SELECT ${alias}.value FROM memory_metadata ${alias}
  JOIN metadata ${alias}_md ON ${alias}_md.id = ${alias}.metadata_id
  WHERE ${alias}.memory_id = m.id
    AND ${alias}_md.entity_type = 'memory'
    AND ${alias}_md.field = '${field}'
  LIMIT 1
)`;

/** True when the memory is auto-imported into Claude's CLAUDE.md chain. */
export const SYNCED_CLAUDE_SQL = `(
  mt.name IN ('assistant-rule', 'commands', 'context', 'pattern')
  AND mts.status_value <> 'deprecated'
  AND COALESCE(${metadataValue('sync_to_claude', 'mm_sc')}, 'true') <> 'false'
)`;

/** True when the memory is auto-imported into Codex's AGENTS.md. */
export const SYNCED_CODEX_SQL = `(
  mt.name = 'assistant-rule'
  AND mts.status_value <> 'deprecated'
  AND COALESCE(${metadataValue('sync_to_codex', 'mm_sx')}, 'false') = 'true'
)`;

/**
 * Select-list fragment adding the sync flags and the memory's full content
 * length to a list query.
 *
 * Length is computed here rather than derived client-side because compact
 * responses ship only a ~200-char excerpt — the card would otherwise have no
 * way to tell a 900-char memory from a 20,000-char one. `memories.content`
 * holds the complete text (memory_chunks mirrors it for search, and the two
 * always agree), so LENGTH on it is the true size.
 */
export const SYNC_FLAGS_SELECT = `${SYNCED_CLAUDE_SQL} AS synced_claude_raw,
          ${SYNCED_CODEX_SQL} AS synced_codex_raw,
          LENGTH(m.content) AS content_length_raw`;
