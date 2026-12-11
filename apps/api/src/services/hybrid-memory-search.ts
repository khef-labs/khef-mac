/**
 * Hybrid memory retrieval: concurrent lexical and semantic legs fused by RRF.
 *
 * This is the orchestration layer. It owns no SQL and no ranking arithmetic —
 * lexical candidates come from the caller (which already owns the keyword
 * query), semantic candidates from `memory-semantic-candidates`, and fusion
 * from `rank-fusion`. What lives here is the part that is genuinely about
 * running two retrieval strategies at once: the exact-identifier short circuit,
 * concurrency, the semantic deadline, and the degradation contract.
 *
 * **Degradation is narrow on purpose.** Only semantic unavailability and
 * timeouts fall back to keyword. A SQL defect, a programming error, or invalid
 * input must surface, not be relabelled "degraded" — a search that quietly
 * returns keyword results whenever the semantic leg throws would hide the exact
 * class of bug this plan spent two phases removing.
 */

import {
  getSemanticCandidates,
  exactIdentifierPreflight,
  SemanticUnavailableError,
  type SemanticCandidateOptions,
  type SemanticCandidateResult,
  type SemanticFailureStage,
  withSemanticAvailability,
} from './memory-semantic-candidates';
import { fuseRankings, computeCountSemantics, RRF_K, type FusedResult } from '../utils/rank-fusion';
import { hasExplicitRecencyIntent } from '../utils/memory-search-concepts';
import { query } from '../db/client';

/** Milliseconds the semantic leg may take before the request degrades to
 *  keyword-only. The original 750 ms threshold was based on an M1 benchmark
 *  (semantic p95 522 ms under sustained 6-way concurrency), but proved too
 *  aggressive on M2 under normal embedding and vector-search load. Three
 *  seconds still bounds degradation well inside the MCP tool deadline while
 *  leaving enough headroom for slower machines and cold local services. */
export const SEMANTIC_DEADLINE_MS = 3_000;

export function semanticDeadlineMs(): number {
  const configured = Number(process.env.KHEF_SEMANTIC_DEADLINE_MS);
  return Number.isFinite(configured) && configured > 0
    ? configured
    : SEMANTIC_DEADLINE_MS;
}

/** Candidate depth per source, independent of page size. Fusing only
 *  `offset + limit` per source is unsound: a dual-source candidate introduced
 *  on a later page can outrank results already shown on an earlier one. */
export const CANDIDATE_DEPTH = 100;

/** Bounded reason enum. Never carries an infrastructure error string — those
 *  leak connection details and change wording between library versions. */
export type DegradationReason =
  | 'semantic_timeout'
  | 'semantic_unavailable';

export type ExecutedMode = 'keyword' | 'semantic' | 'hybrid';

/**
 * Raised when explicit `mode=semantic` cannot run.
 *
 * Hybrid degrades to keyword because it HAS a keyword leg. Semantic-only does
 * not: reporting `executed_mode: 'keyword'` for a request that never ran a
 * lexical query would be a false claim, and returning an empty "degraded
 * keyword" result would present a retrieval failure as a legitimate empty
 * result set. Routes map this to a 503.
 */
export class SemanticModeUnavailableError extends Error {
  readonly reason: DegradationReason;
  readonly stage: SemanticFailureStage;
  constructor(reason: DegradationReason, stage: SemanticFailureStage = 'unknown') {
    super(`semantic retrieval unavailable: ${reason}`);
    this.name = 'SemanticModeUnavailableError';
    this.reason = reason;
    this.stage = stage;
  }
}

export interface SearchMeta {
  requested_mode: ExecutedMode;
  executed_mode: ExecutedMode;
  degraded: boolean;
  reason?: DegradationReason;
  failure_stage?: SemanticFailureStage;
  lexical_candidate_limit?: number;
  /** True when an exact identifier match skipped semantic retrieval entirely.
   *  Not a degradation — the result universe is deliberately keyword-only. */
  exact_identifier_short_circuit?: boolean;
}

export interface HybridSearchResult {
  /** Fused memory ids for the requested page, in order. */
  memoryIds: string[];
  /** The fused results for that page, carrying the score and per-source ranks
   *  that produced the order. Callers need these to report an honest ranking
   *  value: a semantic-only row has no lexical rank, and emitting 0 would
   *  present a fabricated lexical score as the ordering value. */
  results: FusedResult[];
  totalCount: number;
  totalCountIsExact: boolean;
  hasMore: boolean;
  searchMeta: SearchMeta;
  /** Per-source diagnostics. Never logged with query text. */
  diagnostics: {
    lexicalCount: number;
    semanticCount: number;
    semanticDurationMs: number | null;
    uniqueFused: number;
    rounds: number | null;
  };
}

export interface HybridSearchOptions {
  requestedMode: ExecutedMode;
  q: string;
  limit: number;
  offset: number;
  /** Authoritative eligibility predicate, from the caller's keyword pass. */
  filterClause: string;
  filterParams: any[];
  /**
   * Runs the lexical leg, returning memory ids in rank order.
   *
   * Receives the candidate depth and MUST honor it. Fetching `offset + limit`
   * instead reintroduces unstable pagination: a dual-source candidate first
   * seen on a later page can outrank results already shown on an earlier one.
   * The caller owns this function because the keyword SQL differs per route.
   */
  runLexical: (opts: { limit: number }) => Promise<{ rankedIds: string[]; exhausted: boolean }>;
  /** Semantic candidate retrieval. Injected so tests can stall, fail, or fix
   *  ranks without the sidecar. */
  runSemantic?: (opts: { limit: number; onStage: (stage: SemanticFailureStage) => void }) => Promise<SemanticCandidateResult>;
  semanticSource?: SemanticCandidateOptions['source'];
  loadSemanticSource?: () => Promise<SemanticCandidateOptions['source']>;
  embedding?: number[] | null;
  pushdownFilter?: Record<string, unknown>;
  updatedAtById?: Map<string, number>;
  candidateDepth?: number;
  semanticDeadlineMs?: number;
  /**
   * Exact-identifier matches the caller already resolved, ordered above
   * everything else by tier.
   *
   * Normally empty: a caller that finds an exact match serves the request from
   * its keyword path instead of calling this function at all. This exists for
   * the case where a caller wants tier ordering without the short circuit.
   */
  exactIdentifierIds?: string[];
  contextPriorityById?: Map<string, number>;
}

/** Resolves to a sentinel instead of rejecting, so a timeout is a value the
 *  orchestrator handles rather than an exception racing a real error. */
const TIMED_OUT = Symbol('semantic_timeout');

type Outcome<T> =
  | { status: 'fulfilled'; value: T }
  | { status: 'rejected'; reason: any };

/** Observe a promise without letting its rejection escape as unhandled. */
function settle<T>(p: Promise<T>): Promise<Outcome<T>> {
  return p.then(
    (value) => ({ status: 'fulfilled' as const, value }),
    (reason) => ({ status: 'rejected' as const, reason }),
  );
}

/**
 * Defensively bound the lexical window and correct exhaustion for it.
 *
 * A caller that ignores the requested limit and returns more must not be able
 * to report an exact count: truncating a list while keeping `exhausted: true`
 * would claim the corpus was fully enumerated when the extra rows were
 * discarded here. Truncation therefore forces `exhausted` to false.
 */
function normalizeLexical(
  result: { rankedIds: string[]; exhausted: boolean },
  candidateDepth: number,
): { rankedIds: string[]; exhausted: boolean } {
  if (result.rankedIds.length <= candidateDepth) return result;
  return { rankedIds: result.rankedIds.slice(0, candidateDepth), exhausted: false };
}

function withDeadline<T>(p: Promise<T>, ms: number, onTimeout?: () => void): Promise<T | typeof TIMED_OUT> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { onTimeout?.(); resolve(TIMED_OUT); }, ms);
    p.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

/**
 * Should this request bypass semantic retrieval entirely?
 *
 * True when the query is an exact identifier resolving to at least one eligible
 * memory. The caller then serves the whole request from its keyword path, which
 * preserves the keyword count and pagination contract exactly — a bounded
 * candidate window cannot, and capping `total_count` at the candidate depth is
 * a visible regression for any query whose lexical universe is larger.
 *
 * Filter-aware: an identifier matching only memories the filters exclude does
 * NOT short-circuit, or the request would skip semantic retrieval and then
 * return nothing.
 */
export async function shouldShortCircuitForIdentifier(opts: {
  q: string;
  filterClause: string;
  filterParams: any[];
}): Promise<boolean> {
  const pre = await exactIdentifierPreflight(opts);
  return pre.shortCircuit;
}

/** search_meta for a request served by the keyword path because the query was
 *  an exact identifier. Not a degradation: the keyword-only universe is the
 *  intended answer, so `degraded` stays false. */
export function exactIdentifierSearchMeta(requestedMode: ExecutedMode): SearchMeta {
  return {
    requested_mode: requestedMode,
    executed_mode: 'keyword',
    degraded: false,
    exact_identifier_short_circuit: true,
  };
}

/**
 * Run a hybrid (or semantic, or keyword) memory search.
 *
 * Ordering of concerns matters here:
 *  1. Both legs concurrently, semantic under a deadline.
 *  2. Fuse full candidate windows, THEN apply offset/limit — paging each source
 *     separately lets a later page reorder an earlier one.
 *
 * Exact identifiers are NOT handled here. A caller resolves them first (see
 * `shouldShortCircuitForIdentifier`) and serves a hit from its own keyword
 * page; any ids it passes in `exactIdentifierIds` are only used for tier
 * ordering.
 */
export async function hybridMemorySearch(
  opts: HybridSearchOptions,
): Promise<HybridSearchResult> {
  const candidateDepth = opts.candidateDepth ?? CANDIDATE_DEPTH;
  const deadlineMs = opts.semanticDeadlineMs ?? semanticDeadlineMs();
  const wantsSemantic = opts.requestedMode === 'hybrid' || opts.requestedMode === 'semantic';

  // Exact identifiers are handled by the CALLER, before this function runs.
  //
  // `shouldShortCircuitForIdentifier` must be consulted first, and a hit served
  // from the caller's own keyword page. This function deliberately has no
  // preflight of its own: an internal one could only produce a tier ordering
  // over a bounded RRF candidate window, which caps total_count at the
  // candidate depth and drops pages beyond it — precisely the contract the
  // caller-side short circuit exists to preserve. An internal check that
  // detected the identifier and then fused anyway would look like a safety net
  // while still returning the wrong pagination, so there is none.
  //
  // Callers pass any confirmed exact ids in `exactIdentifierIds` so the tier
  // can order them; see the route adapters.
  const exactIds: string[] = opts.exactIdentifierIds ?? [];

  // 2. Both legs concurrently.
  //
  // Both promises are created up front and settled together. Awaiting the
  // semantic deadline first would make an immediate lexical failure wait up to
  // the full deadline behind a stalled semantic leg, and throwing on an
  // unexpected semantic error before the lexical promise is observed would turn
  // a later lexical rejection into an unhandled rejection.
  // Invoked through Promise.resolve().then so a SYNCHRONOUS throw from an
  // injected callback still becomes a rejected promise — thrown inline, it
  // would escape before the other leg had a rejection handler attached.
  const lexicalPromise = opts.requestedMode === 'semantic'
    ? Promise.resolve({ rankedIds: [] as string[], exhausted: true })
    : Promise.resolve().then(() => opts.runLexical({ limit: candidateDepth }));

  const semanticStarted = Date.now();
  let semanticStage: SemanticFailureStage = 'unknown';
  let deadlineStage: SemanticFailureStage = 'unknown';
  const onStage = (stage: SemanticFailureStage) => { semanticStage = stage; };
  const semanticPromise: Promise<SemanticCandidateResult | typeof TIMED_OUT> | null =
    wantsSemantic
      ? withDeadline(
            Promise.resolve().then(async () => {
              if (opts.runSemantic) return opts.runSemantic({ limit: candidateDepth, onStage });
              let source = opts.semanticSource;
              if (!source && opts.loadSemanticSource) {
                onStage('index');
                source = await withSemanticAvailability(opts.loadSemanticSource, 'index');
              }
              return getSemanticCandidates({
                q: opts.q,
                embedding: opts.embedding,
                limit: candidateDepth,
                  source: source!,
                  onStage,
                filterClause: opts.filterClause,
                filterParams: opts.filterParams,
                pushdownFilter: opts.pushdownFilter,
                  contextPriorityById: opts.contextPriorityById,
                });
            }),
          deadlineMs,
            () => { deadlineStage = semanticStage; },
        )
      : null;

  // Observe both immediately so neither rejection can ever be unhandled, even
  // though we may stop waiting on one of them below.
  const lexicalSettled = settle(lexicalPromise);
  const semanticSettled = semanticPromise ? settle(semanticPromise) : null;

  // Act on whichever leg settles FIRST, tagged so we know which it was.
  //
  // Waiting for a specific leg is wrong in both directions. Awaiting lexical
  // first makes an immediate lexical failure wait out a stalled semantic
  // deadline; awaiting semantic first hangs forever on an already-known
  // programming error when lexical never settles. Only a fatal outcome short
  // circuits — a degradable semantic outcome still needs the lexical leg.
  const firstFatal = await Promise.race([
    lexicalSettled.then((o) => ({ leg: 'lexical' as const, outcome: o })),
    semanticSettled
      ? semanticSettled.then((o) => ({ leg: 'semantic' as const, outcome: o }))
      : new Promise<never>(() => {}),
  ]);

  if (firstFatal.leg === 'lexical' && firstFatal.outcome.status === 'rejected') {
    // Keyword IS the fallback, so its failure has nothing to fall back to.
    throw firstFatal.outcome.reason;
  }
  if (
    firstFatal.leg === 'semantic' &&
    firstFatal.outcome.status === 'rejected' &&
    !(firstFatal.outcome.reason instanceof SemanticUnavailableError)
  ) {
    // A programming or SQL error from the semantic leg is already known to be
    // fatal, so surface it now rather than blocking on a lexical leg that may
    // never settle.
    throw firstFatal.outcome.reason;
  }

  const lexicalOutcome = await lexicalSettled;
  if (lexicalOutcome.status === 'rejected') throw lexicalOutcome.reason;

  const semanticOutcome = semanticSettled ? await semanticSettled : null;

  let semanticResult: SemanticCandidateResult | null = null;
  let degradedReason: DegradationReason | undefined;
    let failureStage: SemanticFailureStage | undefined;
  let semanticDurationMs: number | null = null;

  if (semanticOutcome) {
    semanticDurationMs = Date.now() - semanticStarted;
    if (semanticOutcome.status === 'rejected') {
      // ONLY infrastructure unavailability degrades. A SQL error, a null
      // dereference, or a bad filter snapshot is a real defect and must reach
      // the caller — swallowing it would turn a broken hybrid search into a
      // silently keyword-only one that looks healthy.
      if (semanticOutcome.reason instanceof SemanticUnavailableError) {
        degradedReason = 'semantic_unavailable';
          failureStage = semanticOutcome.reason.stage;
      } else {
        throw semanticOutcome.reason;
      }
    } else if (semanticOutcome.value === TIMED_OUT) {
      degradedReason = 'semantic_timeout';
        failureStage = deadlineStage;
    } else {
      semanticResult = semanticOutcome.value;
    }
  }

  // Explicit semantic mode has no keyword leg to fall back to. Claiming
  // executed_mode 'keyword' for a request that ran no lexical query would be
  // false, and an empty result would present failure as a legitimate answer.
  if (degradedReason && opts.requestedMode === 'semantic') {
      throw new SemanticModeUnavailableError(degradedReason, failureStage);
  }

  const lexical = normalizeLexical(lexicalOutcome.value, candidateDepth);

  // 3. Fuse full windows, then page.
  const sources = [];
  if (opts.requestedMode !== 'semantic') {
    sources.push({ name: 'lexical', rankedIds: lexical.rankedIds });
  }
  if (semanticResult) {
    sources.push({
      name: 'semantic',
      rankedIds: semanticResult.candidates.slice(0, candidateDepth).map((c) => c.memoryId),
    });
  }

    let tieDates = opts.updatedAtById;
    if (hasExplicitRecencyIntent(opts.q)) {
      const ids = [...new Set(sources.flatMap(source => source.rankedIds))];
      if (ids.length > 0) {
        const dates = await query<{ id: string; created_at: Date }>(
          'SELECT id, created_at FROM memories WHERE id = ANY($1::uuid[])', [ids],
        );
        tieDates = new Map(dates.map(row => [row.id, new Date(row.created_at).getTime()]));
      }
    }
    const fused = fuseRankings({
    sources,
    exactIdentifierIds: exactIds,
      updatedAtById: tieDates,
      preferRecencyOnScoreTie: hasExplicitRecencyIntent(opts.q),
      contextPriorityById: opts.contextPriorityById,
  });

  const sourcesExhausted: boolean[] = [];
  if (opts.requestedMode !== 'semantic') sourcesExhausted.push(lexical.exhausted);
  // Exactness follows source exhaustion ONLY. A filled candidate window means
  // retrieval stopped looking, not that nothing remains — Phase 1 reports these
  // as independent facts precisely so they cannot be conflated here.
  if (semanticResult) sourcesExhausted.push(semanticResult.sourceExhausted);
  // A degraded leg contributed nothing, so the count cannot be exhaustive.
  if (degradedReason) sourcesExhausted.push(false);

  const counts = computeCountSemantics({
    fusedCount: fused.length,
    offset: opts.offset,
    limit: opts.limit,
    sourcesExhausted,
  });

  const executedMode: ExecutedMode = degradedReason
    ? 'keyword'
    : opts.requestedMode;

  const page = fused.slice(opts.offset, opts.offset + opts.limit);

  return {
    memoryIds: page.map((r) => r.memoryId),
    results: page,
    ...counts,
    searchMeta: {
      requested_mode: opts.requestedMode,
      executed_mode: executedMode,
      degraded: degradedReason !== undefined,
      ...(degradedReason ? { reason: degradedReason } : {}),
        ...(failureStage ? { failure_stage: failureStage } : {}),
    },
    diagnostics: {
      lexicalCount: lexical.rankedIds.length,
      semanticCount: semanticResult?.candidates.length ?? 0,
      semanticDurationMs,
      uniqueFused: fused.length,
      rounds: semanticResult?.rounds ?? null,
    },
  };
}

export { RRF_K, SemanticUnavailableError };
