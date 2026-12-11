/** Offline, deliberately small technical concept neighborhoods. These only add
 * anchored candidates; they never rewrite exact identifiers or strict syntax. */
const NEIGHBORHOODS = [
  ['ssrf', 'server side request forgery', 'public ip guard', 'redirect guard'],
  ['private', 'internal', 'loopback'],
  ['address', 'ip'],
  ['oauth', 'authorization'],
  ['token', 'credential', 'bearer'],
  ['expiry', 'expiration', 'expire'],
  ['lock', 'mutex'],
  ['timeout', 'deadline'],
] as const;

const QUERY_NOISE = new Set(['a', 'an', 'the', 'in', 'on', 'for', 'of', 'to', 'and', 'with',
  'find', 'show', 'me', 'memory', 'memories', 'about', 'please', 'created', 'recently']);
export const CONCEPT_CANDIDATE_LIMIT = 200;
export const WEAK_STRICT_LIMIT = 8;

export function hasExplicitRecencyIntent(q: string): boolean {
  return !q.includes('"') && !/\bNOT\s+created\b/i.test(q) && /(?:^|\s)created\s+(?:recently|lately)\b/i.test(q);
}

export function stripRecencyIntent(q: string): string {
  return hasExplicitRecencyIntent(q) ? q.replace(/\bcreated\s+(?:recently|lately)\b/gi, '').trim() : q;
}

export function relevanceDateTieSql(q: string): string {
  return `${hasExplicitRecencyIntent(q) ? 'm.created_at DESC, ' : ''}m.updated_at DESC, m.id ASC`;
}

export function fallbackOrderSql(q: string, sort: string, order: 'asc' | 'desc', slideOrder?: string): string {
  if (sort === 'created_at' || sort === 'updated_at' || sort === 'title') {
    return `ORDER BY m.${sort} ${order.toUpperCase()}, m.id ASC`;
  }
  if (sort === 'slide_order' && slideOrder) {
    return `ORDER BY ${slideOrder} ${order.toUpperCase()} NULLS LAST, m.created_at ASC, m.id ASC`;
  }
  return `ORDER BY strict_match_tier DESC, identifier_tier DESC, search_rank DESC, ${relevanceDateTieSql(q)}`;
}

/** Quotes and boolean OR require their exact parser semantics. Do not relax
 * those expressions. Simple exclusions remain enforced by the fallback SQL. */
export function relaxationTerms(q: string): { positive: string; excluded: string[] } | null {
  if (q.includes('"') || /\bor\b/i.test(q)) return null;
  const words = q.trim().split(/\s+/);
  const excluded = words.filter(word => word.startsWith('-')).map(word => word.slice(1));
  if (excluded.some(word => !/^[a-z0-9]+$/i.test(word))) return null;
  return { positive: words.filter(word => !word.startsWith('-')).join(' '), excluded };
}

export function conceptQuery(q: string): { anchor: string; groups: string[][] } | null {
  const terms = relaxationTerms(q);
  if (!terms) return null;
  const words = [...new Set(terms.positive.toLowerCase().split(/[^a-z0-9]+/))]
    .filter(word => word.length >= 2 && !QUERY_NOISE.has(word));
  if (words.length < 2 || words.length > 6) return null;
  const groups = words.map(word => NEIGHBORHOODS.find(group => group.some(term => term === word)));
  const anchor = words.filter((word, index) => !groups[index] && word.length >= 3).join(' ');
  if (!anchor || !groups.some(Boolean)) return null;
  // Variants in the same neighborhood are one concept, never extra coverage.
  const concepts = [...new Set(groups.filter(Boolean))].map(group => [...group!] as string[]);
  concepts.unshift([anchor]);
  return { anchor, groups: concepts };
}
