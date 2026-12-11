/**
 * Reciprocal rank fusion for memory retrieval.
 *
 * Pure and deterministic: no I/O, no clock, no database. Everything here is a
 * function of its arguments, which is what lets the arithmetic, the tie order,
 * and the exact-identifier override be tested exhaustively rather than observed
 * through a route.
 *
 * **Why RRF and not a weighted sum of scores.** Measured in Phase 0: semantic
 * cosine similarities cluster in 0.48–0.63 while `ts_rank_cd` spans 0 to 4+.
 * Those scales are not comparable, and normalizing them per-request makes a
 * result's position depend on what else happened to be retrieved. RRF discards
 * magnitudes and fuses *rank positions*, so the incompatibility stops mattering.
 *
 * Authority is deliberately NOT applied here. Each source applies it to its own
 * ordering before fusion (see `memory-semantic-candidates`), so a lexical
 * candidate would otherwise be weighted twice — once inside its SQL rank and
 * again on the fused score.
 */

/** Rank-fusion smoothing constant. Larger k flattens the contribution curve, so
 *  a first-place hit in one source cannot dominate a result that both sources
 *  rank highly. 60 is the value from the original RRF paper and the plan's
 *  starting point; tune only from the recorded benchmark grid. */
export const RRF_K = 60;

/** A ranked list from one retrieval source. */
export interface FusionSource {
  /** Identifies the source in diagnostics, e.g. 'lexical' | 'semantic'. */
  name: string;
  /** Memory ids in rank order, best first. Must already be deduplicated. */
  rankedIds: string[];
  /** Relative contribution. Equal weights initially, per the plan. */
  weight?: number;
}

export interface FusedResult {
  memoryId: string;
  /** Σ weight / (k + rank), 1-based rank. */
  score: number;
  /** 1-based rank per source that returned this id. Absent sources are omitted,
   *  which is what makes "found by semantic only" visible downstream. */
  ranks: Record<string, number>;
  /** Identifier tier carried through fusion, applied as an override on sort. */
  identifierTier: number;
}

export interface FuseOptions {
  sources: FusionSource[];
  k?: number;
  /**
   * Memory ids that matched an exact identifier. These sort above everything
   * else regardless of fused score — the same retrieval contract the lexical
   * path enforces with `identifier_tier`. Typing a memory's handle must return
   * that memory, however strongly other memories score on the same words.
   */
  exactIdentifierIds?: Iterable<string>;
  /**
   * Tie-break input: `updated_at` epoch ms per memory. Optional; missing
   * entries sort last among ties, never first, so an unknown timestamp cannot
   * jump a known one.
   */
  updatedAtById?: Map<string, number>;
  /** Explicit recency intent breaks equal fused scores before source ranks. */
  preferRecencyOnScoreTie?: boolean;
  /** Team-only fixed six-decimal relevance buckets, then ownership. */
  contextPriorityById?: Map<string, number>;
}

/**
 * Fuse ranked lists into one ordering.
 *
 * The tie order is total and fully specified — exact tier, fused score, then
 * each source's rank (missing last), then recency, then id. Every level is
 * needed: without the source-rank levels two ids with identical fused scores
 * would order by Map insertion, which varies with retrieval timing and makes
 * pagination unstable across requests.
 */
export function fuseRankings(opts: FuseOptions): FusedResult[] {
  const k = opts.k ?? RRF_K;
  const exact = new Set(opts.exactIdentifierIds ?? []);
  const sourceNames = opts.sources.map((s) => s.name);

  const byId = new Map<string, FusedResult>();

  for (const source of opts.sources) {
    const weight = source.weight ?? 1;
    // Guard against a source repeating an id: the first (best) position wins,
    // so a duplicate cannot inflate a result's score by contributing twice.
    const seen = new Set<string>();

    source.rankedIds.forEach((memoryId, index) => {
      if (seen.has(memoryId)) return;
      seen.add(memoryId);

      const rank = index + 1; // 1-based: rank 0 would divide by k alone.
      const contribution = weight / (k + rank);

      const existing = byId.get(memoryId);
      if (existing) {
        existing.score += contribution;
        existing.ranks[source.name] = rank;
      } else {
        byId.set(memoryId, {
          memoryId,
          score: contribution,
          ranks: { [source.name]: rank },
          identifierTier: exact.has(memoryId) ? 1 : 0,
        });
      }
    });
  }

  // An exact-identifier match that neither source ranked still belongs in the
  // result — the tier is a retrieval contract, not a re-ordering of what
  // retrieval happened to find.
  for (const id of exact) {
    if (!byId.has(id)) {
      byId.set(id, { memoryId: id, score: 0, ranks: {}, identifierTier: 1 });
    }
  }

  const results = [...byId.values()];

  results.sort((a, b) => {
    if (a.identifierTier !== b.identifierTier) return b.identifierTier - a.identifierTier;
    if (opts.contextPriorityById) {
      const delta = Math.round(b.score * 1e6) - Math.round(a.score * 1e6);
      if (delta) return delta;
      const priority = (opts.contextPriorityById.get(b.memoryId) ?? 0) - (opts.contextPriorityById.get(a.memoryId) ?? 0);
      if (priority) return priority;
    }
    if (a.score !== b.score) return b.score - a.score;
      if (opts.preferRecencyOnScoreTie) {
        const left = opts.updatedAtById?.get(a.memoryId) ?? Number.NEGATIVE_INFINITY;
        const right = opts.updatedAtById?.get(b.memoryId) ?? Number.NEGATIVE_INFINITY;
        if (left !== right) return right - left;
      }

    // Source ranks, in the order sources were supplied. A result a source did
    // not return sorts after one it did.
    for (const name of sourceNames) {
      const ra = a.ranks[name] ?? Number.POSITIVE_INFINITY;
      const rb = b.ranks[name] ?? Number.POSITIVE_INFINITY;
      if (ra !== rb) return ra - rb;
    }

    const ua = opts.updatedAtById?.get(a.memoryId) ?? Number.NEGATIVE_INFINITY;
    const ub = opts.updatedAtById?.get(b.memoryId) ?? Number.NEGATIVE_INFINITY;
    if (ua !== ub) return ub - ua;

    return a.memoryId < b.memoryId ? -1 : a.memoryId > b.memoryId ? 1 : 0;
  });

  return results;
}

/** Why a count may be approximate. */
export type CountExactness = {
  totalCount: number;
  totalCountIsExact: boolean;
  hasMore: boolean;
};

/**
 * Pagination and count semantics for a fused result set.
 *
 * Semantic retrieval cannot cheaply produce an exhaustive corpus count, so
 * `total_count` is the deduplicated union inside the fixed candidate window and
 * `total_count_is_exact` says whether that equals the corpus truth.
 *
 * Exactness requires EVERY source to have been exhausted. A filled candidate
 * window is not exhaustion — it means retrieval stopped looking, and more may
 * exist behind it. Phase 1 reports these as independent facts
 * (`sourceExhausted` vs `candidateWindowFilled`) precisely so this function
 * cannot conflate them.
 */
export function computeCountSemantics(opts: {
  fusedCount: number;
  offset: number;
  limit: number;
  /** One flag per source: was that source exhausted? */
  sourcesExhausted: boolean[];
}): CountExactness {
  const totalCountIsExact = opts.sourcesExhausted.every(Boolean);
  const consumed = opts.offset + opts.limit;

  return {
    totalCount: opts.fusedCount,
    totalCountIsExact,
    // More results exist if the window holds them, or if a source might still
    // have candidates we never retrieved.
    hasMore: consumed < opts.fusedCount || !totalCountIsExact,
  };
}
