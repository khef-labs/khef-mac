/**
 * Shared SQL construction for memory keyword search.
 *
 * Two routes serve near-identical keyword search: `GET /api/memories`
 * (cross-project) and `GET /api/projects/:id/memories` (project-scoped). They
 * carried duplicate copies of the ranking CTE, the boost expressions, and the
 * fallback tokenizer, so every ranking change had to land twice or the two
 * endpoints silently diverged.
 *
 * This module owns the pieces that must stay identical. Routes keep only what
 * genuinely differs: scope and filter parsing, and response shaping.
 *
 * Global, project, and unified search share the strict and bounded recall
 * sources so ranking changes do not silently diverge between entrypoints.
 */
import { normalizeWebsearchQuery } from './search-query';
import { conceptQuery, CONCEPT_CANDIDATE_LIMIT, fallbackOrderSql, relaxationTerms, relevanceDateTieSql, stripRecencyIntent, WEAK_STRICT_LIMIT } from './memory-search-concepts';

/** Relative weight per match source. Title outranks content; chunks sit just
 *  below content because a chunk is a fragment of the same document. */
export const MATCH_WEIGHTS = {
  title: 3.0,
  content: 1.0,
  chunk: 0.8,
  /** Tag matches are a flat signal — a tag either applies or it does not, so
   *  there is no relevance gradient to measure. */
  tag: 0.05,
  /** Identifier matches rely on tier ordering, not rank, so this only needs to
   *  be non-zero enough to carry the row into the result set. */
  identifier: 0.01,
} as const;

/** Multiplier applied when the query's case-significant tokens match exactly. */
export const CASE_BOOST = 1.3;

/** Flat bonus when a memory's title starts with the query's first token. */
export const TITLE_PREFIX_BONUS = 0.3;

/** Minimum token length kept by the prefix-expansion tokenizer. */
export const FALLBACK_MIN_TOKEN_LENGTH = 3;

/** Maximum tokens the fallback will OR together. */
export const FALLBACK_MAX_TOKENS = 5;

/** Rank multiplier applied to every prefix branch. It weakens that signal,
 *  but a strong title match can still outrank a weak strict content match —
 *  useful when the sole strict hit is an irrelevant log. */
export const FALLBACK_RANK_FACTOR = 0.6;

export type SearchMode = 'all' | 'content' | 'tags';

/**
 * Identifier precedence tiers.
 *
 * Exact identifier matches are a retrieval contract, not a relevance opinion:
 * if you type a memory's handle you want that memory, regardless of how
 * strongly some other memory scores on the same words. Ordering by tier BEFORE
 * text relevance guarantees that. A numeric bonus cannot — any fixed bonus is
 * eventually beaten by a high enough ts_rank_cd.
 */
export const IDENTIFIER_TIER = {
  exact: 1,
  none: 0,
} as const;

/**
 * Bounded relevance bonuses for non-exact identifier matches.
 *
 * These deliberately do NOT sort ahead of text relevance. An earlier revision
 * gave prefix and contains their own ordering tiers, and a topic query that
 * collided with a handle namespace was silently converted into an identifier
 * lookup: `session summary` normalizes to `session-summary`, which prefix-matched
 * 14 handles, and those 14 buried the canonical `how-session-summary-works` at
 * rank 16. Exactness is a retrieval contract; partial handle overlap is only
 * evidence, so it contributes to the score and nothing more.
 */
export const IDENTIFIER_BONUS = {
  prefix: 0.5,
  contains: 0.2,
} as const;

/**
 * Minimum normalized-query length for NON-EXACT identifier matching.
 *
 * Mirrors FALLBACK_MIN_TOKEN_LENGTH: a fragment this short is noise, not a
 * handle reference. Exact matches are always honored regardless of length, so
 * a memory genuinely handled `ab` is still reachable by name.
 */
export const IDENTIFIER_MIN_PARTIAL_LENGTH = 3;

/**
 * Does a normalized handle contain the normalized query at TOKEN BOUNDARIES?
 *
 * Raw substring matching is far too loose on a hyphenated namespace: measured
 * on the live corpus, `position('sum' in handle) > 0` matched 35 handles
 * (`consumer`, `summarize`, ...) where boundary matching matched 1, and a
 * single character `a` matched 1,140. Interior lexical overlap is not a handle
 * reference.
 *
 * Boundary forms, against the normalized `a-b-c` shape:
 *   starts with  `<q>-`
 *   ends with    `-<q>`
 *   contains     `-<q>-`
 *
 * Exactness is handled separately by the tier and is deliberately excluded
 * here, so the bonus never stacks on top of the precedence a tier already gives.
 *
 * `length($q) >= N` guards every branch, so a short query contributes nothing
 * rather than dragging in the corpus.
 */
function boundaryOverlapSql(normalizedParam: string): string {
  return `(
            length(${normalizedParam}) >= ${IDENTIFIER_MIN_PARTIAL_LENGTH}
            AND (
              ${NORMALIZED_HANDLE_SQL} LIKE ${normalizedParam} || '-%'
              OR ${NORMALIZED_HANDLE_SQL} LIKE '%-' || ${normalizedParam}
              OR position('-' || ${normalizedParam} || '-' in ${NORMALIZED_HANDLE_SQL}) > 0
            )
          )`;
}

/**
 * The single retrieval predicate for identifier matching — exact OR boundary
 * overlap. Used by the match branch, the count branch, and (minus the exact
 * arm) the bonus, so the three can never disagree about what matched.
 */
export function identifierMatchPredicate(normalizedParam: string, uuidParam?: string | null): string {
  const uuidClause = uuidParam ? `m.id = ${uuidParam}::uuid OR ` : '';
  return `(
            ${uuidClause}(${normalizedParam} <> '' AND ${NORMALIZED_HANDLE_SQL} = ${normalizedParam})
            OR ${boundaryOverlapSql(normalizedParam)}
          )`;
}

/**
 * Fold an identifier into a comparable form: lowercase, split on any run of
 * non-alphanumerics, drop empties, rejoin with `-`.
 *
 * Applied identically to stored handles and to the user's query, so
 * `Ctx DB Schema`, `ctx_db_schema`, and `ctx-db-schema` all resolve to the same
 * key. Postgres-side normalization must mirror this exactly — see
 * `NORMALIZED_HANDLE_SQL`.
 */
export function normalizeIdentifier(raw: string): string {
  return String(raw)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .join('-');
}

/**
 * SQL mirror of `normalizeIdentifier` for the stored handle.
 *
 * `regexp_replace(..., '[^a-z0-9]+', '-', 'g')` collapses runs exactly as the
 * JS split does; trimming leading/trailing '-' matches dropping empty pieces.
 */
export const NORMALIZED_HANDLE_SQL =
  `btrim(regexp_replace(lower(coalesce(m.handle, '')), '[^a-z0-9]+', '-', 'g'), '-')`;

/** True when a string is a UUID, so it can be matched against memories.id. */
export function isUuidLike(raw: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(raw).trim());
}

export interface IdentifierTierOptions {
  /** Placeholder holding the normalized query, e.g. `$4`. */
  normalizedParam: string;
  /** Placeholder holding the raw query, for UUID comparison. Omit when the
   *  query is not UUID-shaped so no uuid cast is attempted. */
  uuidParam?: string | null;
}

/**
 * A CASE expression yielding the identifier tier for each row.
 *
 * Kept as a separate select expression rather than folded into search_rank so
 * the ORDER BY can sort on it first and the value stays inspectable.
 */
export function identifierTierExpr(opts: IdentifierTierOptions): string {
  const { normalizedParam, uuidParam } = opts;
  const uuidBranch = uuidParam ? `WHEN m.id = ${uuidParam}::uuid THEN ${IDENTIFIER_TIER.exact}` : '';
  return `CASE
            ${uuidBranch}
            WHEN ${normalizedParam} <> '' AND ${NORMALIZED_HANDLE_SQL} = ${normalizedParam} THEN ${IDENTIFIER_TIER.exact}
            ELSE ${IDENTIFIER_TIER.none}
          END`;
}

/**
 * Bonus added to search_rank for a non-exact identifier overlap. Exact matches
 * get nothing here — they are already handled by the tier, and adding a bonus
 * on top would distort relevance ordering among other exact matches.
 */
export function identifierBonusExpr(opts: IdentifierTierOptions): string {
  const { normalizedParam } = opts;
  const minLen = IDENTIFIER_MIN_PARTIAL_LENGTH;
  return `+ CASE
            WHEN ${normalizedParam} = '' OR length(${normalizedParam}) < ${minLen} THEN 0
            WHEN ${NORMALIZED_HANDLE_SQL} = ${normalizedParam} THEN 0
            WHEN ${NORMALIZED_HANDLE_SQL} LIKE ${normalizedParam} || '-%' THEN ${IDENTIFIER_BONUS.prefix}
            WHEN ${NORMALIZED_HANDLE_SQL} LIKE '%-' || ${normalizedParam}
                 OR position('-' || ${normalizedParam} || '-' in ${NORMALIZED_HANDLE_SQL}) > 0 THEN ${IDENTIFIER_BONUS.contains}
            ELSE 0
          END`;
}

/**
 * The identifier match branch for the ranking CTE.
 *
 * Rank is deliberately low: tier ordering decides placement, so this only has
 * to put the row into the result set. Giving it a large rank would distort
 * relevance ordering among rows that share a tier.
 */
export function identifierMatchUnion(opts: {
  whereClause: string;
  normalizedParam: string;
  uuidParam?: string | null;
}): string {
  const { whereClause, normalizedParam, uuidParam } = opts;
  return `
          SELECT DISTINCT m.id, ${MATCH_WEIGHTS.identifier} AS rank
          FROM memories m
          WHERE ${whereClause}${identifierMatchPredicate(normalizedParam, uuidParam)}
        `;
}

/** The identifier branch for the COUNT query — same predicate, id only. */
export function identifierCountUnion(opts: {
  whereClause: string;
  normalizedParam: string;
  uuidParam?: string | null;
}): string {
  const { whereClause, normalizedParam, uuidParam } = opts;
  return `
          SELECT m.id as memory_id
          FROM memories m
          WHERE ${whereClause}${identifierMatchPredicate(normalizedParam, uuidParam)}
        `;
}

export interface CountSourceOptions {
  /** Conditions common to every branch, already joined and ending in `AND `
   *  (or empty). */
  whereClause: string;
  /** SQL expression producing the tsquery. */
  searchQuery: string;
  /** Parameter placeholder holding the raw query text, for tag LIKE matching. */
  tagPattern: string;
  mode: SearchMode;
}

/**
 * The UNION branches used to count total matches.
 *
 * These MUST cover the same sources as `matchSourceUnions`, or `total_count`
 * and `has_more` disagree with the rows actually returned. They are built here
 * for exactly that reason: the count query previously omitted the title branch,
 * so a memory matching only in its title was returned by the result query and
 * never counted. That was latent — nothing in the corpus matched title-only at
 * the time — but adding identifier match sources would have made it routine.
 *
 * Only the id is selected; ranking is irrelevant to a count.
 */
export function countSourceUnions(opts: CountSourceOptions): string[] {
  const { whereClause, searchQuery, tagPattern, mode } = opts;
  const unions: string[] = [];

  if (mode === 'all' || mode === 'content') {
    unions.push(`
          SELECT m.id as memory_id
          FROM memories m
          WHERE ${whereClause}to_tsvector('english', coalesce(m.title,'')) @@ ${searchQuery}
        `);
    unions.push(`
          SELECT m.id as memory_id
          FROM memories m
          WHERE ${whereClause}m.content_tsv @@ ${searchQuery}
        `);
    unions.push(`
          SELECT mc.memory_id
          FROM memory_chunks mc
          INNER JOIN memories m ON mc.memory_id = m.id
          WHERE ${whereClause}mc.content_tsv @@ ${searchQuery}
        `);
  }

  if (mode === 'all' || mode === 'tags') {
    unions.push(`
          SELECT m.id as memory_id
          FROM memories m
          INNER JOIN memory_tags mta ON m.id = mta.memory_id
          INNER JOIN tags t ON mta.tag_id = t.id
          WHERE ${whereClause}LOWER(t.name) LIKE '%' || LOWER(${tagPattern}) || '%'
        `);
  }

  return unions;
}

/**
 * Tokens for the zero-result fallback.
 *
 * Splits on any run of non-alphanumerics. An earlier version split on
 * whitespace and then *stripped* punctuation, which collapsed
 * `dbx-database-explorer` into the single nonexistent token
 * `dbxdatabaseexplorer` — so the fallback that exists to rescue zero-result
 * searches could not rescue the most common zero-result case, a hyphenated
 * handle.
 *
 * Tokens shorter than FALLBACK_MIN_TOKEN_LENGTH are dropped: a two-character
 * prefix match (`db:*`) matches so much of the corpus that it adds noise rather
 * than recall. `ctx-db-schema` therefore falls back on `ctx` and `schema`.
 */
export function fallbackTokens(q: string): string[] {
  return String(q)
    .split(/[^A-Za-z0-9]+/)
    .map((token) => token.toLowerCase())
    .filter((token) => token.length >= FALLBACK_MIN_TOKEN_LENGTH)
    .slice(0, FALLBACK_MAX_TOKENS);
}

/**
 * A sole strict match retains the legacy prefix rescue. Recognized technical
 * neighborhoods also permit a bounded anchored pass below WEAK_STRICT_LIMIT:
 * several superficial strict hits must not suppress vocabulary-mismatch recall.
 */
export function shouldExpandSparseStrictQuery(q: string, strictCount: number): boolean {
  if (!relaxationTerms(normalizeWebsearchQuery(q))) return false;
  return /\s/.test(String(q).trim()) && fallbackTokens(q).length >= 2 &&
    (strictCount === 1 || (strictCount < WEAK_STRICT_LIMIT && conceptQuery(q) !== null));
}

/**
 * The fallback's tag branch: each token matched as a whole-word prefix against
 * tag names. Separate from `matchSourceUnions` because the fallback matches
 * per-token placeholders rather than the single raw query string.
 *
 * `firstTagParamIndex` is the 1-based index of the first token placeholder; the
 * caller must have pushed one parameter per token, in order.
 */
export function fallbackTagUnion(opts: {
  whereClause: string;
  tokenCount: number;
  firstTagParamIndex: number;
}): string {
  const { whereClause, tokenCount, firstTagParamIndex } = opts;
  const conditions = Array.from(
    { length: tokenCount },
    (_, i) => `LOWER(t.name) LIKE LOWER($${firstTagParamIndex + i})`,
  ).join(' OR ');
  return `
          SELECT DISTINCT m.id, ${MATCH_WEIGHTS.tag} AS rank
          FROM memories m
          INNER JOIN memory_tags mta ON m.id = mta.memory_id
          INNER JOIN tags t ON mta.tag_id = t.id
          WHERE ${whereClause}(${conditions})
        `;
}

/** Build the `to_tsquery` prefix-match expression used by the fallback. */
export function fallbackTsQuery(tokens: string[]): string {
  return tokens.map((t) => `${t}:*`).join(' | ');
}

/**
 * The case-sensitivity multiplier, as a SQL fragment.
 * Returns '' when the query has no case-significant tokens, preserving the
 * no-boost path for all-lowercase queries.
 */
export function caseBoostExpr(paramIndex: number | null): string {
  if (!paramIndex) return '';
  return `* CASE WHEN (coalesce(m.title,'') ~ $${paramIndex}
                       OR m.content ~ $${paramIndex}
                       OR coalesce(m.handle,'') ~ $${paramIndex})
                  THEN ${CASE_BOOST} ELSE 1.0 END`;
}

/**
 * The title starts-with bonus, as a SQL fragment. Handles the common
 * "Decision: X" / "Bug: Y" title shape, which otherwise loses to content-dense
 * matches under ts_rank_cd.
 */
export function titlePrefixBonusExpr(paramIndex: number | null): string {
  if (!paramIndex) return '';
  return `+ CASE WHEN LOWER(coalesce(m.title,'')) LIKE $${paramIndex} THEN ${TITLE_PREFIX_BONUS} ELSE 0 END`;
}

/**
 * The first alphanumeric token of a query, for the title-prefix bonus. Returns
 * null when it is too short to be meaningful as a prefix.
 */
export function titlePrefixToken(searchText: string): string | null {
  const first = (searchText.match(/[A-Za-z0-9]+/)?.[0] ?? '').toLowerCase();
  return first.length >= 3 ? first : null;
}

export interface MatchSourceOptions {
  /** Conditions common to every branch, already joined and ending in `AND `
   *  (or empty). Scope and filters live here. */
  whereClause: string;
  /** SQL expression producing the tsquery, e.g. `websearch_to_tsquery(...)`. */
  searchQuery: string;
  /** Parameter placeholder holding the raw query text, for tag LIKE matching. */
  tagPattern: string;
  mode: SearchMode;
  /** Scales every branch. The fallback passes FALLBACK_RANK_FACTOR so its
   *  results rank below real full-text hits. */
  rankFactor?: number;
  /** Omit the tag branch. The fallback does not tag-match. */
  includeTags?: boolean;
}

/**
 * The UNION branches of the ranking CTE — one per match source.
 *
 * Every branch yields `(id, rank)`. The caller wraps them in
 * `WITH matching_memories AS (...)` and aggregates with MAX(rank), so a memory
 * matching in several places keeps its strongest signal rather than summing
 * into an inflated score.
 */
export function matchSourceUnions(opts: MatchSourceOptions): string[] {
  const { whereClause, searchQuery, tagPattern, mode } = opts;
  const factor = opts.rankFactor ?? 1.0;
  const includeTags = opts.includeTags ?? true;
  const unions: string[] = [];

  if (mode === 'all' || mode === 'content') {
    unions.push(`
          SELECT DISTINCT m.id, ts_rank_cd(to_tsvector('english', coalesce(m.title,'')), ${searchQuery}) * ${MATCH_WEIGHTS.title * factor} AS rank
          FROM memories m
          WHERE ${whereClause} to_tsvector('english', coalesce(m.title,'')) @@ ${searchQuery}
        `);
    unions.push(`
          SELECT DISTINCT m.id, ts_rank_cd(m.content_tsv, ${searchQuery}) * ${MATCH_WEIGHTS.content * factor} AS rank
          FROM memories m
          WHERE ${whereClause} m.content_tsv @@ ${searchQuery}
        `);
    unions.push(`
          SELECT DISTINCT mc.memory_id AS id, ts_rank_cd(mc.content_tsv, ${searchQuery}) * ${MATCH_WEIGHTS.chunk * factor} AS rank
          FROM memory_chunks mc
          INNER JOIN memories m ON mc.memory_id = m.id
          WHERE ${whereClause} mc.content_tsv @@ ${searchQuery}
        `);
  }

  if (includeTags && (mode === 'all' || mode === 'tags')) {
    unions.push(`
          SELECT DISTINCT m.id, ${MATCH_WEIGHTS.tag} AS rank
          FROM memories m
          INNER JOIN memory_tags mta ON m.id = mta.memory_id
          INNER JOIN tags t ON mta.tag_id = t.id
          WHERE ${whereClause}LOWER(t.name) LIKE '%' || LOWER(${tagPattern}) || '%'
        `);
  }

  return unions;
}

export interface OuterFilterSpec {
  tag?: string;
  handle?: string;
  name?: string;
  externalUrl?: string;
}

/**
 * Google editors add share-specific query strings and fragments after `/edit`.
 * Treat those variants as the same document while retaining exact matching for
 * external URLs that do not use that shape.
 */
export function normalizeExternalUrlForSearch(value: string): string {
  return value.trim().replace(/(\/edit)(?:[/?#].*)$/, '$1');
}

export function externalUrlFilterCondition(paramIndex: number): string {
  return `EXISTS (
    SELECT 1 FROM memory_metadata mm_url
    JOIN metadata md_url ON mm_url.metadata_id = md_url.id
    WHERE mm_url.memory_id = m.id
      AND md_url.field = 'external-source-url'
      AND regexp_replace(mm_url.value, '(/edit)([/?#].*)$', '\\1') = $${paramIndex}
  )`;
}

/**
 * Tag / handle / title constraints as pre-CTE conditions.
 *
 * The routes apply these AFTER the ranking CTE by appending joins and WHERE
 * clauses to the outer SELECT. That works for the strict pass but left the
 * fallback free to ignore them — a scoped fallback returned five rows for a tag
 * that matches nothing.
 *
 * Expressing them as conditions on `m` lets the fallback carry them in the same
 * filter clause as every other constraint, so there is one place they can be
 * forgotten instead of four. Tag uses EXISTS rather than a join so it cannot
 * multiply rows.
 *
 * Returns the conditions plus the parameter values to append, in order.
 */
export function outerFilterConditions(
  spec: OuterFilterSpec,
  startParamIndex: number,
): { conditions: string[]; params: any[] } {
  const conditions: string[] = [];
  const params: any[] = [];
  let idx = startParamIndex;

  if (spec.tag) {
    conditions.push(
      `EXISTS (SELECT 1 FROM memory_tags mta_f JOIN tags t_f ON mta_f.tag_id = t_f.id
               WHERE mta_f.memory_id = m.id AND t_f.name = $${idx})`,
    );
    params.push(spec.tag);
    idx++;
  } else {
    // handle/name are only honored when no tag filter is present, matching the
    // strict pass's precedence.
    if (spec.handle) {
      conditions.push(`m.handle = $${idx}`);
      params.push(spec.handle);
      idx++;
    }
    if (spec.name) {
      conditions.push(`m.title = $${idx}`);
      params.push(spec.name);
      idx++;
    }
  }

  if (spec.externalUrl) {
    conditions.push(externalUrlFilterCondition(idx));
    params.push(spec.externalUrl);
    idx++;
  }

  return { conditions, params };
}

export interface FallbackPlan {
  /** Ordered parameter values for the fallback query. */
  params: any[];
  /** UNION branches for the ranking CTE. */
  ctes: string[];
  /** Title starts-with bonus fragment, or '' when not applicable. */
  titleBonusExpr: string;
  /** Tokens the plan was built from — empty means do not run a fallback. */
  tokens: string[];
  /** Present when a sparse strict result must be retained in the expanded set. */
  identifierTierExpr?: string;
  identifierBonusExpr?: string;
  /** Additional concept candidates are bounded independently of page size. */
  conceptCandidateLimit?: number;
}

/**
 * Build the complete zero-result fallback plan: tokens, parameters, match
 * branches, tag branch, and title bonus.
 *
 * Both search routes call this. The fallback previously existed twice and the
 * copies diverged in a way that mattered: the cross-project route rebuilt only
 * project/type/status, silently dropping hidden-project exclusion, date bounds,
 * pinned, sync flags, min_length, and knowledge-family expansion — so a query
 * that matched nothing strictly could return rows the strict pass would have
 * filtered out, including memories from hidden projects.
 *
 * The fix is structural: callers pass the filter clause and parameters they
 * already built for the strict pass, verbatim. There is no second resolution of
 * filters, so there is nothing to drift.
 *
 * `filterClause` must already end in `AND ` (or be empty), matching
 * matchSourceUnions.
 */
export function buildFallbackPlan(opts: {
  q: string;
  mode: SearchMode;
  /** Strict-pass filter clause, ending in `AND ` or empty. */
  filterClause: string;
  /** Strict-pass parameter values, in order, matching filterClause. */
  filterParams: any[];
  /** tag / handle / name constraints the strict pass applies outside the CTE. */
  outerFilters?: OuterFilterSpec;
  /** Include strict matches in the same ranked/countable universe. */
  includeStrict?: boolean;
  /** Complete weak strict universe, already resolved by the first pass. */
  strictIds?: string[];
  sort?: string;
  order?: 'asc' | 'desc';
  slideOrderExpr?: string;
}): FallbackPlan {
  const terms = relaxationTerms(normalizeWebsearchQuery(stripRecencyIntent(opts.q)));
  const tokens = terms && opts.mode !== 'tags' ? fallbackTokens(terms.positive) : [];
  if (tokens.length === 0) {
    return { params: [], ctes: [], titleBonusExpr: '', tokens };
  }

  const params = opts.filterParams.slice();

  // Fold the outer constraints into the same filter clause as everything else,
  // so the fallback cannot honor some filters and ignore others.
  let filterClause = opts.filterClause;
  if (opts.outerFilters) {
    const outer = outerFilterConditions(opts.outerFilters, params.length + 1);
    if (outer.conditions.length > 0) {
      filterClause = `${filterClause}${outer.conditions.join(' AND ')} AND `;
      params.push(...outer.params);
    }
  }
  opts = { ...opts, filterClause };

  for (const excluded of terms!.excluded) {
    params.push(excluded);
    const negative = `plainto_tsquery('english', $${params.length})`;
    opts.filterClause += `NOT (m.content_tsv @@ ${negative}
      OR to_tsvector('english', coalesce(m.title,'')) @@ ${negative}
      OR EXISTS (SELECT 1 FROM memory_chunks mc_ex WHERE mc_ex.memory_id=m.id AND mc_ex.content_tsv @@ ${negative})
      ${opts.mode === 'all' ? `OR EXISTS (SELECT 1 FROM memory_tags mta_ex JOIN tags t_ex ON t_ex.id=mta_ex.tag_id
        WHERE mta_ex.memory_id=m.id AND to_tsvector('english', coalesce(t_ex.name,'')) @@ ${negative})` : ''}) AND `;
  }

  const concepts = opts.mode !== 'tags' ? conceptQuery(terms!.positive) : null;
  if (!concepts) params.push(fallbackTsQuery(tokens));
  const tsIndex = params.length;
  const tsQuery = `to_tsquery('english', $${tsIndex})`;

  let ctes = concepts ? [] : matchSourceUnions({
    whereClause: opts.filterClause,
    searchQuery: tsQuery,
    tagPattern: `$${tsIndex}`,
    mode: opts.mode,
    rankFactor: FALLBACK_RANK_FACTOR,
    includeTags: false,
  });

  if (concepts && opts.mode !== 'tags') {
    params.push(concepts.anchor);
    const anchorQuery = `plainto_tsquery('english', $${params.length})`;
    const titleVector = `to_tsvector('english', coalesce(m.title,''))`;
    const tagVector = `to_tsvector('english', coalesce(t.name,''))`;
    const evidence = (query: string) => `(
      m.content_tsv @@ ${query} OR ${titleVector} @@ ${query}
      OR EXISTS (SELECT 1 FROM memory_chunks mc_e WHERE mc_e.memory_id=m.id AND mc_e.content_tsv @@ ${query})
      ${opts.mode === 'all' ? `OR EXISTS (SELECT 1 FROM memory_tags mta_e JOIN tags t ON t.id=mta_e.tag_id
        WHERE mta_e.memory_id=m.id AND ${tagVector} @@ ${query})` : ''})`;
    const coverage = concepts.groups.map(group => {
      const variants = group.map(term => {
        params.push(term);
        return evidence(`plainto_tsquery('english', $${params.length})`);
      });
      return `(CASE WHEN (${variants.join(' OR ')}) THEN 1 ELSE 0 END)`;
    }).join(' + ');
    // Each source has its own indexed predicate; concatenating vectors here
    // would prevent the parent/chunk GIN indexes from generating candidates.
    const anchorSources = [
      `SELECT m.id FROM memories m WHERE ${opts.filterClause}m.content_tsv @@ ${anchorQuery}`,
      `SELECT m.id FROM memories m WHERE ${opts.filterClause}${titleVector} @@ ${anchorQuery}`,
      `SELECT m.id FROM memory_chunks mc_a JOIN memories m ON m.id=mc_a.memory_id
        WHERE ${opts.filterClause}mc_a.content_tsv @@ ${anchorQuery}`,
    ];
    if (opts.mode === 'all') anchorSources.push(
      `SELECT m.id FROM tags t JOIN memory_tags mta_a ON mta_a.tag_id=t.id
        JOIN memories m ON m.id=mta_a.memory_id WHERE ${opts.filterClause}${tagVector} @@ ${anchorQuery}`,
    );
    const explicitSort = ['created_at', 'updated_at', 'title'].includes(opts.sort ?? '') ||
      (opts.sort === 'slide_order' && opts.slideOrderExpr);
    const candidateOrder = explicitSort
      ? fallbackOrderSql(opts.q, opts.sort!, opts.order ?? 'desc', opts.slideOrderExpr)
      : `ORDER BY rank DESC, ${relevanceDateTieSql(opts.q)}`;
    ctes = [`SELECT id, rank FROM (
      WITH anchor_ids AS MATERIALIZED (${anchorSources.join(' UNION ')}),
      evidence_scores AS MATERIALIZED (
        SELECT m.id, m.title, m.created_at, m.updated_at, (${coverage}) AS coverage,
          CASE WHEN ${titleVector} @@ ${anchorQuery} THEN 0.3 ELSE 0 END AS title_anchor_bonus
        FROM anchor_ids ai JOIN memories m ON m.id=ai.id
      )
      SELECT m.id, m.coverage * 0.3 + m.title_anchor_bonus AS rank
        FROM evidence_scores m WHERE m.coverage >= 2
        ${candidateOrder} LIMIT ${CONCEPT_CANDIDATE_LIMIT}
    ) concept_candidates`];
  }

  let strictIdentifierTier: string | undefined;
  let strictIdentifierBonus: string | undefined;
  if (opts.includeStrict) {
    // A sparse strict hit must not disappear when the prefix universe is
    // expanded. Build both sources under the SAME filter clause and aggregate
    // by memory id in the caller, so count and pagination describe one set.
      params.push(normalizeWebsearchQuery(stripRecencyIntent(opts.q)));
    const strictTextParam = `$${params.length}`;
      let strictClause = opts.filterClause;
      if (opts.strictIds) {
        params.push(opts.strictIds);
        strictClause += `m.id = ANY($${params.length}::uuid[]) AND `;
      }
    ctes.push(...matchSourceUnions({
        whereClause: strictClause,
      searchQuery: `websearch_to_tsquery('english', ${strictTextParam})`,
      tagPattern: strictTextParam,
      mode: opts.mode,
    }));
    if (opts.mode === 'all' || opts.mode === 'content') {
      params.push(normalizeIdentifier(opts.q));
      const normalizedParam = `$${params.length}`;
      let uuidParam: string | null = null;
      if (isUuidLike(opts.q)) {
        params.push(String(opts.q).trim());
        uuidParam = `$${params.length}`;
      }
        ctes.push(identifierMatchUnion({ whereClause: strictClause, normalizedParam, uuidParam }));
      strictIdentifierTier = identifierTierExpr({ normalizedParam, uuidParam });
      strictIdentifierBonus = identifierBonusExpr({ normalizedParam, uuidParam });
    }
  }

  // The tag branch matches each token as a whole-word prefix, so it needs one
  // placeholder per token rather than the single tsquery parameter.
  //
  // Push these ONLY when the branch that references them is emitted. Pushing
  // them unconditionally left unused placeholders in content mode, and Postgres
  // rejects the whole statement with "could not determine data type of
  // parameter" — a live 500 on any zero-result content-mode query.
  if (opts.mode === 'all' && !concepts) {
    const firstTagParamIndex = params.length + 1;
    for (const token of tokens) params.push(`${token}%`);
    ctes.push(fallbackTagUnion({
      whereClause: opts.filterClause,
      tokenCount: tokens.length,
      firstTagParamIndex,
    }));
  }

  const firstToken = tokens[0] ?? '';
  let titlePrefixIndex: number | null = null;
  if (firstToken.length >= 3) {
    params.push(`${firstToken}%`);
    titlePrefixIndex = params.length;
  }

  return {
    params, ctes, titleBonusExpr: titlePrefixBonusExpr(titlePrefixIndex), tokens,
    identifierTierExpr: strictIdentifierTier,
    identifierBonusExpr: strictIdentifierBonus,
      ...(concepts && opts.mode !== 'tags' ? { conceptCandidateLimit: CONCEPT_CANDIDATE_LIMIT } : {}),
  };
}

/** Correlated lookup of the search_priority metadata value for the current row. */
export const SEARCH_PRIORITY_SQL = `(
  SELECT mm_sp.value FROM memory_metadata mm_sp
  JOIN metadata md_sp ON md_sp.id = mm_sp.metadata_id
  WHERE mm_sp.memory_id = m.id AND md_sp.field = 'search_priority'
)`;

/**
 * Authority modifiers, applied to base text relevance.
 *
 * A single precedence-ordered CASE rather than multiplied categories: a memory
 * that is both closed AND an evergreen type would otherwise take two
 * multipliers and land somewhere nobody intended. First match wins.
 */
export const AUTHORITY_MODIFIER = {
  canonical: 2.0,
  bookkeeping: 0.25,
  closed: 0.5,
  evergreen: 1.6,
  normal: 1.0,
} as const;

/** Statuses meaning "this work is finished" across the type system. */
export const CLOSED_STATUSES = [
  'done', 'completed', 'archived', 'deprecated', 'superseded', 'canceled',
] as const;

/** Types whose content is written to stay true — the documentation an agent
 *  loads to understand a project, as opposed to a record of one task. */
export const EVERGREEN_TYPES = ['context', 'pattern', 'commands', 'assistant-rule'] as const;

const quoteList = (values: readonly string[]) => values.map((v) => `'${v}'`).join(', ');

/**
 * SQL for the authority modifier.
 *
 * Reads `search_priority` metadata first so an explicit human judgement always
 * beats the inferred default, then falls back to lifecycle and type. Memories
 * with no metadata keep sensible behavior: finished work is demoted, evergreen
 * documentation is promoted, everything else is unchanged.
 *
 * Deliberately NOT applied to identifier_tier — an exact handle stays first
 * regardless of how low its authority is, so a bookkeeping memory remains
 * directly reachable by name.
 */
export function authorityModifierExpr(): string {
  return `CASE
            WHEN ${SEARCH_PRIORITY_SQL} = 'canonical' THEN ${AUTHORITY_MODIFIER.canonical}
            WHEN ${SEARCH_PRIORITY_SQL} = 'bookkeeping' THEN ${AUTHORITY_MODIFIER.bookkeeping}
            WHEN mts.status_value IN (${quoteList(CLOSED_STATUSES)}) THEN ${AUTHORITY_MODIFIER.closed}
            WHEN mt.name IN (${quoteList(EVERGREEN_TYPES)}) THEN ${AUTHORITY_MODIFIER.evergreen}
            ELSE ${AUTHORITY_MODIFIER.normal}
          END`;
}
