import pool from '../db/client';
import {
  buildCaseBoostPattern,
  normalizeWebsearchQuery,
} from '../utils/search-query';
import {
  relevanceDateTieSql,
  stripRecencyIntent,
} from '../utils/memory-search-concepts';
import { shouldShortCircuitForIdentifier } from './hybrid-memory-search';
import {
  buildFallbackPlan,
  shouldExpandSparseStrictQuery,
  matchSourceUnions,
  identifierMatchUnion,
  identifierTierExpr,
  identifierBonusExpr,
  authorityModifierExpr,
  caseBoostExpr,
  titlePrefixBonusExpr,
  titlePrefixToken,
  normalizeIdentifier,
  isUuidLike,
} from '../utils/memory-search-sql';

/**
 * Lexical candidate ids for the fusion leg.
 *
 * Deliberately reuses the shared ranking builder rather than the hand-rolled
 * `ts_rank` query this route used to carry, so identifier precedence, authority
 * weighting, and the title boost apply here exactly as they do on the memory
 * routes.
 */
export async function lexicalMemoryIds(
  q: string,
  filterClause: string,
  filterParams: unknown[],
  depth: number,
  onExpansion?: (limit: number) => void,
  contextPrioritySql?: string,
): Promise<string[]> {
  const params: unknown[] = [...filterParams];
  const searchText = normalizeWebsearchQuery(stripRecencyIntent(q));
  params.push(searchText);
  const searchParamIndex = params.length;

  const ctes = matchSourceUnions({
    whereClause: filterClause,
    searchQuery: `websearch_to_tsquery('english', $${searchParamIndex})`,
    tagPattern: `$${searchParamIndex}`,
    mode: 'all',
  });

  // Every component of the rank expression must match the memory routes, or the
  // same query ranks differently here. Omitting the case boost and title bonus
  // was measured as a real divergence: fused scores differed in the eighth
  // decimal and swapped two adjacent results.
  const casePattern = buildCaseBoostPattern(searchText);
  let caseBoostParamIndex: number | null = null;
  if (casePattern) {
    params.push(casePattern);
    caseBoostParamIndex = params.length;
  }
  const caseBoost = caseBoostExpr(caseBoostParamIndex);

  const firstToken = titlePrefixToken(searchText);
  let titlePrefixParamIndex: number | null = null;
  if (firstToken) {
    params.push(firstToken + '%');
    titlePrefixParamIndex = params.length;
  }
  const titleBonus = titlePrefixBonusExpr(titlePrefixParamIndex);

  params.push(normalizeIdentifier(q));
  const normalizedParam = `$${params.length}`;
  let uuidParam: string | null = null;
  if (isUuidLike(q)) {
    params.push(String(q).trim());
    uuidParam = `$${params.length}`;
  }
  ctes.push(
    identifierMatchUnion({
      whereClause: filterClause,
      normalizedParam,
      uuidParam,
    }),
  );

  params.push(depth);

  const sql = `
    WITH matching_memories AS (
      ${ctes.join(' UNION ')}
    )
    SELECT m.id,
      ${contextPrioritySql ? 'round((' : ''}((MAX(mm.rank) ${caseBoost} ${titleBonus} ${identifierBonusExpr({ normalizedParam, uuidParam })}) * ${authorityModifierExpr()})${contextPrioritySql ? ')::numeric,6)' : ''} AS search_rank,
      ${contextPrioritySql ? `CASE WHEN ${contextPrioritySql} THEN 1 ELSE 0 END` : '0'} AS context_priority,
      ${identifierTierExpr({ normalizedParam, uuidParam })} AS identifier_tier
    FROM memories m
    INNER JOIN matching_memories mm ON m.id = mm.id
    INNER JOIN memory_types mt ON m.memory_type_id = mt.id
    LEFT JOIN memory_type_statuses mts ON m.status_id = mts.id
    GROUP BY m.id, mt.name, mts.status_value
    ORDER BY identifier_tier DESC, search_rank DESC, context_priority DESC, ${relevanceDateTieSql(q)}
    LIMIT $${params.length}
  `;

  const res = await pool.query<{ id: string }>(sql, params);
  if (
    res.rows.length > 0 &&
    (!shouldExpandSparseStrictQuery(q, res.rows.length) ||
      (await shouldShortCircuitForIdentifier({
        q,
        filterClause,
        filterParams,
      })))
  ) {
    return res.rows.map((r) => r.id);
  }

  // Use the same zero/weak-result expansion as the dedicated routes. Strict
  // sources remain in the ranked universe rather than being replaced.
  const plan = buildFallbackPlan({
    q,
    mode: 'all',
    filterClause,
    filterParams: [...filterParams],
    includeStrict: res.rows.length > 0,
    strictIds: res.rows.map((row) => row.id),
  });
  if (plan.tokens.length === 0) return [];
  if (plan.conceptCandidateLimit) onExpansion?.(plan.conceptCandidateLimit);

  const fbParams: unknown[] = plan.params.slice();
  let strictTier = '0';
  if (res.rows.length === 1 && !plan.conceptCandidateLimit) {
    fbParams.push(res.rows[0].id);
    strictTier = `CASE WHEN m.id=$${fbParams.length}::uuid THEN 1 ELSE 0 END`;
  }
  fbParams.push(depth);

  const fbSql = `
    WITH matching_memories AS (
      ${plan.ctes.join(' UNION ')}
    )
    SELECT m.id,
        ${contextPrioritySql ? 'round((' : ''}((MAX(mm.rank) ${plan.titleBonusExpr} ${plan.identifierBonusExpr ?? ''}) * ${authorityModifierExpr()})${contextPrioritySql ? ')::numeric,6)' : ''} AS search_rank,
        ${contextPrioritySql ? `CASE WHEN ${contextPrioritySql} THEN 1 ELSE 0 END` : '0'} AS context_priority,
        ${plan.identifierTierExpr ?? '0'} AS identifier_tier
        , ${strictTier} AS strict_match_tier
    FROM memories m
    INNER JOIN matching_memories mm ON m.id = mm.id
    INNER JOIN memory_types mt ON m.memory_type_id = mt.id
    LEFT JOIN memory_type_statuses mts ON m.status_id = mts.id
    GROUP BY m.id, mt.name, mts.status_value
    ORDER BY strict_match_tier DESC, identifier_tier DESC, search_rank DESC, context_priority DESC, ${relevanceDateTieSql(q)}
    LIMIT $${fbParams.length}
  `;

  const fb = await pool.query<{ id: string }>(fbSql, fbParams);
  return fb.rows.map((r) => r.id);
}
