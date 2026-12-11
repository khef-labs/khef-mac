/**
 * Semantic memory candidate adapter.
 *
 * One place that turns a query (or a precomputed embedding) into an ordered
 * list of *eligible unique memories* with authority applied. Three consumers
 * share it: `GET /api/vector/search`, hybrid retrieval, and the memories leg of
 * `unified_search`.
 *
 * Three things make this non-trivial, and each is a defect this module exists
 * to prevent:
 *
 * 1. **kvec returns chunks, not memories.** A single long memory can occupy the
 *    entire candidate window — measured at `limit=10` returning 4 unique
 *    memories. Dedupe to memories by max similarity, then adaptively over-fetch
 *    until the unique-memory window is filled, results are exhausted, or the
 *    cap is reached.
 *
 * 2. **kvec's metadata filter is not the authoritative eligibility predicate.**
 *    It can push down project and type, but knows nothing about status, tags,
 *    date bounds, pinned, sync flags, min_length, hidden projects, handle/name,
 *    or id_prefix. Eligibility is decided in PostgreSQL using the *caller's own
 *    filter snapshot* — the same clause and parameters the keyword strict pass
 *    built. Nothing here re-resolves filters; that is what let three separate
 *    bypasses exist in the keyword path (commit `928d1465`).
 *
 * 3. **Raw cosine is not the ranking signal.** Authority (`search_priority`,
 *    lifecycle, evergreen type) is applied to similarity and the list re-sorted,
 *    so only rank positions cross into fusion. The adjusted value is never
 *    labelled cosine similarity; raw similarity stays available for diagnostics.
 */

import { query } from '../db/client';
import {
  authorityModifierExpr,
  isUuidLike,
  normalizeIdentifier,
  NORMALIZED_HANDLE_SQL,
} from '../utils/memory-search-sql';

/**
 * Raised when semantic retrieval could not run for infrastructure reasons —
 * the embed sidecar is down, saturated, or timing out.
 *
 * It lives here, at the semantic boundary, rather than in the hybrid service:
 * this module is the only place that knows what the vector backend throws, and
 * putting the classifier downstream would either need a circular import or a
 * second copy of the rule. Callers only ever see this type.
 *
 * The distinction is load-bearing. Only infrastructure failures may degrade a
 * search to keyword-only; a SQL error or a programming mistake must surface as
 * itself, or a permanently broken semantic leg looks like a healthy keyword one.
 */
export type SemanticFailureStage = 'embedding' | 'index' | 'unknown';

export class SemanticUnavailableError extends Error {
  readonly stage: SemanticFailureStage;
  constructor(message = 'semantic backend unavailable', options?: { cause?: unknown; stage?: SemanticFailureStage }) {
    super(message, options);
    this.name = 'SemanticUnavailableError';
    this.stage = options?.stage ?? 'unknown';
  }
}

/**
 * True for vector-backend failures that mean "try again later", not "this input
 * is bad".
 *
 * Matches `@khef/kvec`'s `isTransientEmbedError` structurally rather than by
 * importing it: the marker is a documented `transient === true` property on the
 * error, and matching on the property keeps this module free of a runtime
 * dependency on the embed provider. `instanceof` across package boundaries is
 * also unreliable when a dependency is duplicated.
 */
export function isSemanticInfrastructureFailure(err: unknown): boolean {
  if (err instanceof SemanticUnavailableError) return true;
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { transient?: unknown; name?: unknown; code?: unknown };
  if (e.transient === true) return true;
  if (e.name === 'TransientEmbedError') return true;
  // The sidecar is a local HTTP service; a refused or reset connection is the
  // same class of outage as an explicit transient error.
  return e.code === 'ECONNREFUSED' || e.code === 'ECONNRESET' || e.code === 'ETIMEDOUT';
}

/**
 * Run semantic work, translating only known infrastructure failures.
 *
 * Anything unrecognized propagates unchanged — that is the whole point.
 */
export async function withSemanticAvailability<T>(fn: () => Promise<T>, stage: SemanticFailureStage = 'unknown'): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (isSemanticInfrastructureFailure(err)) {
      throw new SemanticUnavailableError(
        err instanceof SemanticUnavailableError ? err.message : 'semantic backend unavailable',
          { cause: err, stage: err instanceof SemanticUnavailableError && err.stage !== 'unknown' ? err.stage : stage },
      );
    }
    throw err;
  }
}

/** Chunks requested per kvec round when filling the unique-memory window. */
export const SEMANTIC_CHUNK_BATCH = 200;

/** Hard cap on the query WINDOW DEPTH — the largest `limit` sent to kvec on any
 *  round. Not a cap on total rows returned: because each round re-queries from
 *  rank 0, cumulative work exceeds this (see `chunksReturned`). Bounds the worst
 *  case where a few enormous memories dominate every batch. */
export const SEMANTIC_CHUNK_CAP = 1000;

/** Maximum over-fetch rounds, independent of the chunk cap. */
export const SEMANTIC_MAX_ROUNDS = 5;

/**
 * A semantic candidate: one memory, its best chunk similarity, and the
 * authority-adjusted value the ranking actually uses.
 */
export interface SemanticCandidate {
  memoryId: string;
  /** Highest raw cosine similarity across this memory's matching chunks.
   *  Diagnostics only — never the ranking value, never relabelled. */
  rawSimilarity: number;
  /** rawSimilarity * authority modifier. Ranking value. Not a cosine. */
  adjustedScore: number;
  /** Authority modifier applied, for diagnostics. */
  authority: number;
  /** How many chunks of this memory appeared in the fetched window. */
  chunkHits: number;
}

/**
 * Why three separate stop reasons instead of one flag.
 *
 * An earlier version derived `cappedOut = !exhausted`, which labelled the
 * ordinary success case — the candidate window filled — as "hit the cap". Phase
 * 2 derives `total_count_is_exact` and `has_more` from these, and those two
 * situations mean opposite things: a filled window may have more behind it, an
 * exhausted source definitively does not. They are reported independently, and
 * more than one can be true.
 */
export interface SemanticCandidateResult {
  candidates: SemanticCandidate[];
  /** True when the source returned fewer chunks than asked for — nothing more
   *  exists behind this query. The only condition that makes a count exact. */
  sourceExhausted: boolean;
  /** True when enough eligible unique memories were found to fill `limit`. */
  candidateWindowFilled: boolean;
  /** True when widening stopped at the chunk cap or the round limit while the
   *  source may still have had more. */
  fetchLimitReached: boolean;
  /** Depth of the final (largest) query window — the `limit` sent to kvec on
   *  the last round. */
  chunkWindowDepth: number;
  /** Rows actually returned across every round, summed. Because each round
   *  re-queries from rank 0 with a larger limit, this exceeds
   *  `chunkWindowDepth` and is the honest measure of work performed. */
  chunksReturned: number;
  /** Unique memories seen before eligibility filtering. */
  uniqueMemoriesSeen: number;
  rounds: number;
}

/**
 * Minimal shape this adapter needs from a kvec collection. Declaring it
 * structurally (rather than importing `Collection`) is what lets tests inject a
 * stub without the sidecar — the suite must never depend on a live embedder.
 */
export interface SemanticChunkSource {
  embed?(texts: string[]): Promise<number[][]>;
  query(text: string, opts?: { limit?: number; filter?: Record<string, unknown> }): Promise<
    Array<{ score: number; metadata: Record<string, unknown> | null }>
  >;
  queryWithEmbedding(embedding: number[], opts?: { limit?: number; filter?: Record<string, unknown> }): Promise<
    Array<{ score: number; metadata: Record<string, unknown> | null }>
  >;
}

export interface SemanticCandidateOptions {
  onStage?: (stage: SemanticFailureStage) => void;
  /** Query text. Ignored when `embedding` is supplied. */
  q: string;
  /** Precomputed query embedding. When present the adapter must NOT embed
   *  again — `unified_search` embeds once for every vector backend. */
  embedding?: number[] | null;
  /** How many unique eligible memories to try to produce. */
  limit: number;
  /** Chunk source (a kvec collection, or a stub in tests). */
  source: SemanticChunkSource;
  /**
   * Authoritative eligibility predicate, verbatim from the caller's keyword
   * strict pass. Ends in `AND ` or is empty, matching `matchSourceUnions`.
   * Never rebuilt here.
   */
  filterClause: string;
  /** Parameter values matching `filterClause`, in order. */
  filterParams: any[];
  /** Filters kvec can push down cheaply, narrowing before the PG round trip.
   *  Purely an optimization: PG still decides eligibility. */
  pushdownFilter?: Record<string, unknown>;
  /** Chunks per round. */
  chunkBatch?: number;
  /** Hard chunk cap across rounds. */
  chunkCap?: number;
  contextPriorityById?: Map<string, number>;
}

interface EligibilityRow {
  id: string;
  authority: string | number;
}

/**
 * Ask PostgreSQL which of these memory ids are eligible under the caller's
 * filter snapshot, and what authority modifier each carries.
 *
 * The filter clause is the caller's, applied unchanged. The id restriction is
 * appended after the snapshot's parameters so their positions are untouched.
 */
async function filterEligible(
  memoryIds: string[],
  filterClause: string,
  filterParams: any[],
): Promise<Map<string, number>> {
  if (memoryIds.length === 0) return new Map();

  const params = filterParams.slice();
  params.push(memoryIds);
  const idsIndex = params.length;

  const rows = await query<EligibilityRow>(
    `SELECT m.id, ${authorityModifierExpr()} AS authority
       FROM memories m
       JOIN memory_types mt ON mt.id = m.memory_type_id
       JOIN memory_type_statuses mts ON mts.id = m.status_id
      WHERE ${filterClause}m.id = ANY($${idsIndex}::uuid[])`,
    params,
  );

  return new Map(rows.map((r) => [r.id, Number(r.authority)]));
}

/**
 * Retrieve semantic candidates: dedupe chunks to memories, apply the caller's
 * eligibility predicate, weight by authority, and rank.
 *
 * Over-fetches in rounds because eligibility is decided *after* retrieval — a
 * project or status filter can remove most of a batch, and stopping at the
 * first round would report "no semantic result" when the corpus plainly has
 * one. kvec has no cursor, so each round re-queries from rank 0 with a larger
 * limit; `chunkWindowDepth` is the final window and `chunksReturned` the real
 * work performed.
 *
 * The three stop reasons (`sourceExhausted`, `candidateWindowFilled`,
 * `fetchLimitReached`) are reported independently rather than derived from one
 * another, because Phase 2's count-exactness and has-more semantics depend on
 * telling "nothing more exists" from "we stopped looking".
 */
export async function getSemanticCandidates(
  opts: SemanticCandidateOptions,
): Promise<SemanticCandidateResult> {
  const chunkBatch = opts.chunkBatch ?? SEMANTIC_CHUNK_BATCH;
  const chunkCap = opts.chunkCap ?? SEMANTIC_CHUNK_CAP;

  /** Best raw similarity per memory across every round. */
  const bestByMemory = new Map<string, number>();
  const chunkHits = new Map<string, number>();
  /** Eligibility verdicts, so a memory is never re-checked across rounds. */
  const authorityByMemory = new Map<string, number>();
  const ineligible = new Set<string>();

  let chunkWindowDepth = 0;
  let chunksReturned = 0;
  let rounds = 0;
  let sourceExhausted = false;
  let fetchLimitReached = false;

  let embedding = opts.embedding;
  if (embedding == null && opts.source.embed) {
    opts.onStage?.('embedding');
    [embedding] = await withSemanticAvailability(() => opts.source.embed!([opts.q]), 'embedding');
  }

  while (true) {
    if (rounds >= SEMANTIC_MAX_ROUNDS) {
      fetchLimitReached = true;
      break;
    }

    const want = Math.min(chunkBatch * (rounds + 1), chunkCap);
    if (want <= chunkWindowDepth) {
      // The cap has pinned the window; widening further is impossible.
      fetchLimitReached = true;
      break;
    }

    rounds++;
    chunkWindowDepth = want;

    const queryOpts = {
      limit: want,
      filter:
        opts.pushdownFilter && Object.keys(opts.pushdownFilter).length > 0
          ? opts.pushdownFilter
          : undefined,
    };

    // Reuse the caller's embedding when supplied. unified_search embeds once
    // for every vector backend; a second call here would double sidecar cost
    // and is explicitly forbidden by the plan.
    // `!= null` rather than truthiness: an empty or otherwise invalid embedding
    // should reach the embedding path and be rejected there, not silently fall
    // through to a second embed.
    const stage = embedding != null ? 'index' : 'unknown';
    opts.onStage?.(stage);
    const results = await withSemanticAvailability(() =>
      embedding != null
        ? opts.source.queryWithEmbedding(embedding, queryOpts)
        : opts.source.query(opts.q, queryOpts),
    stage);

    // Each round re-queries from rank 0 with a larger limit, so the returned
    // set supersedes the previous one rather than extending it. Depth is the
    // window size; returned rows accumulate as the real work measure.
    chunksReturned += results.length;

    if (results.length < want) sourceExhausted = true;

    // Each round re-queries from rank 0, so its result set supersedes the last
    // rather than extending it. Chunk counts are therefore rebuilt from this
    // round's results, never accumulated across rounds.
    chunkHits.clear();
    const freshIds: string[] = [];
    for (const r of results) {
      const memoryId = (r.metadata ?? {})['memory_id'] as string | undefined;
      if (!memoryId) continue;

      const prior = bestByMemory.get(memoryId);
      if (prior === undefined || r.score > prior) {
        bestByMemory.set(memoryId, r.score);
      }
      chunkHits.set(memoryId, (chunkHits.get(memoryId) ?? 0) + 1);

      if (!authorityByMemory.has(memoryId) && !ineligible.has(memoryId)) {
        freshIds.push(memoryId);
      }
    }

    if (freshIds.length > 0) {
      const unique = [...new Set(freshIds)];
      const eligible = await filterEligible(unique, opts.filterClause, opts.filterParams);
      for (const id of unique) {
        const authority = eligible.get(id);
        if (authority === undefined) {
          ineligible.add(id);
        } else {
          authorityByMemory.set(id, authority);
        }
      }
    }

    if (authorityByMemory.size >= opts.limit) break;
    if (sourceExhausted) break;
    if (chunkWindowDepth >= chunkCap) {
      fetchLimitReached = true;
      break;
    }
  }

  const candidates: SemanticCandidate[] = [];
  for (const [memoryId, authority] of authorityByMemory) {
    const rawSimilarity = bestByMemory.get(memoryId) ?? 0;
    candidates.push({
      memoryId,
      rawSimilarity,
      adjustedScore: rawSimilarity * authority,
      authority,
      chunkHits: chunkHits.get(memoryId) ?? 0,
    });
  }

  // Authority is applied here, once, before any fusion sees this list. Ties
  // break on raw similarity then id so the order is total and reproducible.
  candidates.sort(
    (a, b) =>
      (opts.contextPriorityById ?
        Math.round(b.adjustedScore * 1e6) - Math.round(a.adjustedScore * 1e6) ||
        (opts.contextPriorityById.get(b.memoryId) ?? 0) - (opts.contextPriorityById.get(a.memoryId) ?? 0) : 0) ||
      b.adjustedScore - a.adjustedScore ||
      b.rawSimilarity - a.rawSimilarity ||
      (a.memoryId < b.memoryId ? -1 : a.memoryId > b.memoryId ? 1 : 0),
  );

  // Bound the candidate depth. The loop stops once `limit` eligible memories
  // exist, but the final batch can contribute many more than that — a diverse
  // 200-chunk batch against limit=100 would otherwise hand fusion 200
  // candidates and silently widen the fixed window Phase 2 depends on.
  const bounded = candidates.slice(0, opts.limit);

  return {
    candidates: bounded,
    sourceExhausted,
    candidateWindowFilled: candidates.length >= opts.limit,
    fetchLimitReached,
    chunkWindowDepth,
    chunksReturned,
    uniqueMemoriesSeen: bestByMemory.size,
    rounds,
  };
}

/**
 * Result of the exact-identifier preflight.
 *
 * `shortCircuit` is the contract: when true, the caller runs keyword-only
 * retrieval for the whole request and performs no semantic memory work on any
 * page. That keeps direct lookup fast (no sidecar round trip) and keeps the
 * result universe stable across pagination.
 */
export interface IdentifierPreflight {
  shortCircuit: boolean;
  /** Eligible memory ids matching the identifier exactly. Diagnostics; the
   *  keyword path re-resolves them through its own tiered query. */
  matchedIds: string[];
}

/**
 * Cheap, filter-aware check for whether the query is an exact identifier that
 * resolves to at least one *eligible* memory.
 *
 * Filter-aware matters: a handle that matches a memory the caller's filters
 * exclude must NOT short-circuit, or the request would skip semantic retrieval
 * and then return nothing. Eligibility is decided with the caller's snapshot,
 * unchanged — the same rule as `filterEligible`.
 *
 * Mirrors `identifierTierExpr`'s exact branch (UUID or normalized handle) via
 * the shared `NORMALIZED_HANDLE_SQL`, so the preflight and the keyword tier can
 * never disagree about what "exact" means.
 */
export async function exactIdentifierPreflight(opts: {
  q: string;
  filterClause: string;
  filterParams: any[];
}): Promise<IdentifierPreflight> {
  const raw = String(opts.q ?? '').trim();
  const normalized = normalizeIdentifier(raw);
  const uuidShaped = isUuidLike(raw);

  if (!normalized && !uuidShaped) {
    return { shortCircuit: false, matchedIds: [] };
  }

  const params = opts.filterParams.slice();
  params.push(normalized);
  const normIndex = params.length;

  let uuidClause = '';
  if (uuidShaped) {
    params.push(raw);
    uuidClause = `m.id = $${params.length}::uuid OR `;
  }

  const rows = await query<{ id: string }>(
    `SELECT m.id
       FROM memories m
       JOIN memory_types mt ON mt.id = m.memory_type_id
       JOIN memory_type_statuses mts ON mts.id = m.status_id
      WHERE ${opts.filterClause}(
              ${uuidClause}($${normIndex} <> '' AND ${NORMALIZED_HANDLE_SQL} = $${normIndex})
            )
      LIMIT 10`,
    params,
  );

  return { shortCircuit: rows.length > 0, matchedIds: rows.map((r) => r.id) };
}
