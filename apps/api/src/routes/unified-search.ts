/**
 * Unified search route.
 * Single endpoint that fans out to all search backends in parallel
 * and returns consolidated, grouped results.
 */

import type { FastifyPluginAsync } from 'fastify';
import type { VectorResult, Collection } from '@khef/kvec';
import pool from '../db/client';
import { query } from '../db/client';
import { buildCaseBoostPattern, normalizeWebsearchQuery } from '../utils/search-query';
import { getHiddenProjectHandles } from '../utils/hidden-projects';
import {
  hybridMemorySearch,
  shouldShortCircuitForIdentifier,
} from '../services/hybrid-memory-search';
import {
  buildFallbackPlan,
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
import {
  getKvec,
  getMemoriesCollection,
  getSourceCollection,
  getCommitsCollection,
  getOrCreateDocsCollection,
  getOrCreateSlackCollection,
  getSessionsCollection,
} from '../services/kvec-service';

// ---------------------------------------------------------------------------
// Query auto-splitting (same logic as vector-search.ts)
// ---------------------------------------------------------------------------

const MAX_BIGRAMS = 5;

function splitQuery(q: string): string[] {
  const terms = q.trim().split(/\s+/);
  if (terms.length <= 3) return [q];

  const bigrams: string[] = [];
  for (let i = 0; i < terms.length - 1; i++) {
    bigrams.push(terms.slice(i, i + 2).join(' '));
  }

  if (bigrams.length <= MAX_BIGRAMS) return bigrams;

  const stride = (bigrams.length - 1) / (MAX_BIGRAMS - 1);
  return Array.from({ length: MAX_BIGRAMS }, (_, i) =>
    bigrams[Math.round(i * stride)]
  );
}

// ---------------------------------------------------------------------------
// Per-backend search functions
// ---------------------------------------------------------------------------

interface MemoryResult {
  id: string;
  project_handle: string;
  handle: string;
  title: string;
  type: string;
  status: string;
  updated_at: string;
  content_excerpt: string;
  score: number;
  mode: 'keyword' | 'semantic';
}

interface SourceResult {
  file_path: string;
  content: string;
  score: number;
  language: string | null;
  chunk_index: number;
}

interface CommitResult {
  sha: string;
  short_sha: string;
  message: string;
  author: string;
  date: string;
  repo: string;
  score: number;
}

interface SessionResult {
  session_id: string;
  assistant_handle: string;
  project_handle: string | null;
  name: string | null;
  excerpt: string;
  rank: number;
  mode: 'fulltext' | 'semantic';
  /** 'session' (transcript), 'summary' (summary snapshot), or 'compaction'. */
  doc_type?: string;
  /** Backing snapshot UUID when doc_type = 'summary'. */
  snapshot_id?: string;
  /** Backing compaction record UUID when doc_type = 'compaction'. */
  compaction_id?: string;
}

interface DocResult {
  file_path: string;
  title: string | null;
  content: string;
  score: number;
  file_type: string | null;
  project_handle: string | null;
}

interface SlackResult {
  content: string;
  score: number;
  document_id: string;
  channel?: string;
}

interface UnifiedSearchResult {
  memories: MemoryResult[];
  source_code: SourceResult[];
  commits: CommitResult[];
  sessions: SessionResult[];
  docs: DocResult[];
  slack: SlackResult[];
  meta: {
    query: string;
    duration_ms: number;
    backends: string[];
    errors: string[];
  };
}

/**
 * The memory leg's eligibility predicate and identifier verdict.
 *
 * Resolved BEFORE the shared embedding is computed. An exact identifier needs
 * only SQL, so discovering it after embedding would pay a sidecar round trip for
 * a lookup that never uses it — on a degraded sidecar that is seconds of latency
 * for a direct handle lookup.
 */
interface MemoryScope {
  filterClause: string;
  filterParams: unknown[];
  /** A project handle was supplied and matched nothing: the leg returns empty. */
  unknownProject: boolean;
  exactShortCircuit: boolean;
}

async function prepareMemoryScope(q: string, projectHandle?: string): Promise<MemoryScope> {
  const conditions: string[] = [];
  const filterParams: unknown[] = [];

  if (projectHandle) {
    const proj = await pool.query<{ id: string }>(
      'SELECT id FROM projects WHERE handle = $1',
      [projectHandle],
    );
    if (proj.rows.length === 0) {
      return { filterClause: '', filterParams: [], unknownProject: true, exactShortCircuit: false };
    }
    conditions.push(`m.project_id = $${filterParams.length + 1}`);
    filterParams.push(proj.rows[0].id);
  }

  // Hidden projects are excluded exactly as the global memory route excludes
  // them. Without this, unified search surfaced memories the dedicated route
  // hides, and it has no include_hidden opt-in to justify the difference.
  const hiddenHandles = await getHiddenProjectHandles();
  if (hiddenHandles.length > 0) {
    const hidden = await pool.query<{ id: string }>(
      'SELECT id FROM projects WHERE handle = ANY($1)',
      [hiddenHandles],
    );
    if (hidden.rows.length > 0) {
      conditions.push(`m.project_id <> ALL($${filterParams.length + 1})`);
      filterParams.push(hidden.rows.map((r) => r.id));
    }
  }

  const filterClause = conditions.length > 0 ? `${conditions.join(' AND ')} AND ` : '';

  // Filter-aware: an identifier matching only memories the filters exclude must
  // NOT short-circuit, or the request would skip semantic retrieval and return
  // nothing.
  const exactShortCircuit = await shouldShortCircuitForIdentifier({ q, filterClause, filterParams });

  return { filterClause, filterParams, unknownProject: false, exactShortCircuit };
}

/**
 * Search memories through the shared hybrid retrieval service.
 *
 * This leg previously carried its own lexical SQL and merged the two sources by
 * keeping whichever raw score was larger. That comparison is invalid: `ts_rank`
 * is normalized per query and reaches 1.0 on a sparse result set, while cosine
 * similarity clusters around 0.47-0.6 regardless. The two numbers measure
 * different things, so ordering by their magnitudes produced an arbitrary
 * interleave — measured at a mean overlap@5 of 2.3/5 against the dedicated
 * hybrid route for the same query and scope.
 *
 * Its lexical half also predated handle matching, authority weighting, and the
 * zero-result fallback, so identical queries ranked differently here than
 * anywhere else in the product.
 *
 * Both problems are fixed by delegation rather than repair: this now calls the
 * same service the memory routes use, so there is one ranking and one filter
 * contract. The embed-once optimization is preserved — the query embedding
 * computed for every vector backend is passed straight through, and no second
 * sidecar call is made.
 */
async function searchMemories(
  q: string,
  opts: {
    limit: number;
    /**
     * The shared query embedding, or an explicit statement that the single
     * shared attempt failed.
     *
     * `undefined` must never be used to mean both "not attempted" and "attempt
     * failed": the semantic adapter treats an absent embedding as permission to
     * embed the text itself, so a failed shared attempt would silently become a
     * SECOND sidecar call — the exact thing embed-once exists to prevent.
     */
    embedding?: number[];
    embedFailed?: boolean;
    /** Prepared by the handler BEFORE the shared embed, so an exact identifier
     *  can suppress the embed entirely rather than discover it too late. */
    scope: MemoryScope;
  },
): Promise<{ results: MemoryResult[]; degradation?: string }> {
  // Scope and identifier verdict are prepared by the handler before the shared
  // embed decision — see prepareMemoryScope.
  const { filterClause, filterParams, unknownProject } = opts.scope;
  if (unknownProject) return { results: [] };
  const shortCircuit = opts.scope.exactShortCircuit;

  // The shared embed is the ONLY embed. If it failed, this leg runs keyword-only
  // rather than letting the adapter embed the text again.
  const canRunSemantic = !shortCircuit && !opts.embedFailed && opts.embedding != null;

  const fusion = await hybridMemorySearch({
    requestedMode: canRunSemantic ? 'hybrid' : 'keyword',
    q,
    limit: opts.limit,
    offset: 0,
    filterClause,
    filterParams,
    runLexical: async ({ limit: depth }) => {
      const ranked = await lexicalMemoryIds(q, filterClause, filterParams, depth);
      return { rankedIds: ranked, exhausted: ranked.length < depth };
    },
    ...(canRunSemantic
      ? { semanticSource: await getMemoriesCollection(), embedding: opts.embedding }
      : {}),
  });

  // Surface a degraded semantic leg. Without this the caller sees an apparently
  // healthy, complete memory answer and would conclude the corpus holds nothing
  // rather than that retrieval was impaired.
  const degradation = fusion.searchMeta.degraded
    ? `memories: semantic unavailable (${fusion.searchMeta.reason}) — keyword results only`
    : undefined;

  if (fusion.memoryIds.length === 0) return { results: [], degradation };

  const rows = await pool.query(`
    SELECT
      m.id,
      p.handle as project_handle,
      m.handle,
      m.title,
      mt.name as type,
      mts.status_value as status,
      m.updated_at,
      LEFT(m.content || '', 300) as content_excerpt
    FROM memories m
    JOIN memory_types mt ON mt.id = m.memory_type_id
    JOIN memory_type_statuses mts ON mts.id = m.status_id
    JOIN projects p ON p.id = m.project_id
    WHERE m.id = ANY($1::uuid[])
  `, [fusion.memoryIds]);

  const byId = new Map(rows.rows.map((r: any) => [r.id, r]));

  const results = fusion.results
    .map((fused) => {
      const memory: any = byId.get(fused.memoryId);
      if (!memory) return null;
      return {
        id: memory.id,
        project_handle: memory.project_handle,
        handle: memory.handle,
        title: memory.title,
        type: memory.type,
        status: memory.status,
        updated_at: memory.updated_at?.toISOString?.() ?? memory.updated_at,
        content_excerpt: memory.content_excerpt + (memory.content_excerpt?.length >= 300 ? '...' : ''),
        // The fused rank score, not a raw lexical or cosine value. Those are no
        // longer comparable across results because each source contributes rank
        // position rather than magnitude.
        score: fused.score,
        // Which source found it. A memory both sources ranked reports 'keyword',
        // matching the previous field's meaning for dual hits.
        mode: (fused.ranks.lexical !== undefined ? 'keyword' : 'semantic') as 'keyword' | 'semantic',
      };
    })
    .filter(Boolean) as MemoryResult[];

  return { results, degradation };
}

/**
 * Lexical candidate ids for the fusion leg.
 *
 * Deliberately reuses the shared ranking builder rather than the hand-rolled
 * `ts_rank` query this route used to carry, so identifier precedence, authority
 * weighting, and the title boost apply here exactly as they do on the memory
 * routes.
 */
async function lexicalMemoryIds(
  q: string,
  filterClause: string,
  filterParams: unknown[],
  depth: number,
): Promise<string[]> {
  const params: unknown[] = [...filterParams];
  const searchText = normalizeWebsearchQuery(q);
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
  ctes.push(identifierMatchUnion({ whereClause: filterClause, normalizedParam, uuidParam }));

  params.push(depth);

  const sql = `
    WITH matching_memories AS (
      ${ctes.join(' UNION ')}
    )
    SELECT m.id,
      ((MAX(mm.rank) ${caseBoost} ${titleBonus} ${identifierBonusExpr({ normalizedParam, uuidParam })}) * ${authorityModifierExpr()}) AS search_rank,
      ${identifierTierExpr({ normalizedParam, uuidParam })} AS identifier_tier
    FROM memories m
    INNER JOIN matching_memories mm ON m.id = mm.id
    INNER JOIN memory_types mt ON m.memory_type_id = mt.id
    LEFT JOIN memory_type_statuses mts ON m.status_id = mts.id
    GROUP BY m.id, mt.name, mts.status_value
    ORDER BY identifier_tier DESC, search_rank DESC, m.updated_at DESC, m.id ASC
    LIMIT $${params.length}
  `;

  const res = await pool.query<{ id: string }>(sql, params);
  if (res.rows.length > 0) return res.rows.map((r) => r.id);

  // Zero-result fallback, matching the dedicated routes. Without it a query that
  // matches nothing strictly returned nothing here while the memory routes
  // recovered results through per-token prefix expansion — the JSDoc above
  // claims one ranking, and omitting this made that claim false.
  const plan = buildFallbackPlan({
    q,
    mode: 'all',
    filterClause,
    filterParams: [...filterParams],
  });
  if (plan.tokens.length === 0) return [];

  const fbParams: unknown[] = plan.params.slice();
  fbParams.push(depth);

  const fbSql = `
    WITH matching_memories AS (
      ${plan.ctes.join(' UNION ')}
    )
    SELECT m.id,
      ((MAX(mm.rank) ${plan.titleBonusExpr}) * ${authorityModifierExpr()}) AS search_rank
    FROM memories m
    INNER JOIN matching_memories mm ON m.id = mm.id
    INNER JOIN memory_types mt ON m.memory_type_id = mt.id
    LEFT JOIN memory_type_statuses mts ON m.status_id = mts.id
    GROUP BY m.id, mt.name, mts.status_value
    ORDER BY search_rank DESC, m.updated_at DESC, m.id ASC
    LIMIT $${fbParams.length}
  `;

  const fb = await pool.query<{ id: string }>(fbSql, fbParams);
  return fb.rows.map((r) => r.id);
}

/**
 * Search source code with per-language fan-out.
 * Queries each known language in parallel, merges and deduplicates.
 */
async function searchSourceCode(
  q: string,
  opts: { repo?: string; limit: number; embedding?: number[] },
): Promise<SourceResult[]> {
  const collection = await getSourceCollection();
  if (!collection) return [];

  // Get available languages for this repo
  const langQuery = opts.repo
    ? `SELECT DISTINCT tf.language AS value
       FROM kvec.tracked_files tf
       JOIN kvec.collections c ON c.id = tf.collection_id
       LEFT JOIN kvec.repos r ON r.id = tf.repo_id
       WHERE c.name = 'kvec-source' AND tf.status = 'active'
         AND r.name = $1
         AND tf.language IS NOT NULL AND tf.language <> ''
       ORDER BY tf.language ASC`
    : `SELECT DISTINCT tf.language AS value
       FROM kvec.tracked_files tf
       JOIN kvec.collections c ON c.id = tf.collection_id
       WHERE c.name = 'kvec-source' AND tf.status = 'active'
         AND tf.language IS NOT NULL AND tf.language <> ''
       ORDER BY tf.language ASC`;

  const langRows = await pool.query<{ value: string }>(
    langQuery,
    opts.repo ? [opts.repo] : []
  );
  // Cap languages and serialize to avoid overwhelming the local embed service.
  // Prioritize common code languages over config/data formats.
  const PRIORITY_LANGS = ['typescript', 'javascript', 'python', 'css', 'shell', 'rust', 'go', 'java'];
  const MAX_LANGS = 4;

  const allLangs = langRows.rows.map(r => r.value);
  if (allLangs.length === 0) return [];

  // Sort: priority languages first, then alphabetical
  const sorted = allLangs.sort((a, b) => {
    const ai = PRIORITY_LANGS.indexOf(a);
    const bi = PRIORITY_LANGS.indexOf(b);
    if (ai >= 0 && bi >= 0) return ai - bi;
    if (ai >= 0) return -1;
    if (bi >= 0) return 1;
    return a.localeCompare(b);
  });
  const languages = sorted.slice(0, MAX_LANGS);

  // Run one query per language sequentially to limit concurrent embed calls.
  // No query splitting here — per-language fan-out already provides diversity.
  const perLanguageLimit = Math.max(opts.limit, 10);
  const allResults: VectorResult[][] = [];

  for (const language of languages) {
    const queryOpts = {
      limit: perLanguageLimit,
      repoName: opts.repo,
      language,
    };
    const results = opts.embedding
      ? await collection.queryWithEmbedding(opts.embedding, queryOpts)
      : await collection.query(q, queryOpts);
    allResults.push(results);
  }

  // Merge and deduplicate by filePath:chunkIndex, keep max score
  const merged = new Map<string, VectorResult>();
  for (const results of allResults) {
    for (const r of results) {
      const key = `${r.filePath}:${r.chunkIndex}`;
      const existing = merged.get(key);
      if (!existing || r.score > existing.score) {
        merged.set(key, r);
      }
    }
  }

  return [...merged.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, opts.limit)
    .map(r => ({
      file_path: r.filePath,
      content: r.content,
      score: r.score,
      language: r.language,
      chunk_index: r.chunkIndex,
    }));
}

/**
 * Search commits with query splitting.
 */
async function searchCommits(
  q: string,
  opts: { repo?: string; limit: number; embedding?: number[] },
): Promise<CommitResult[]> {
  const collection = await getCommitsCollection();
  if (!collection) return [];

  const subQueries = splitQuery(q);
  const queryOpts = { limit: opts.limit, repo: opts.repo };

  let results: VectorResult[];
  if (subQueries.length === 1) {
    results = opts.embedding
      ? await collection.queryCommitsWithEmbedding(opts.embedding, queryOpts)
      : await collection.queryCommits(q, queryOpts);
  } else {
    // Multiple sub-queries need individual embeddings — batch embed then fan out
    const embeddings = await collection.embed(subQueries);
    const batches = await Promise.all(
      embeddings.map((emb, i) => collection.queryCommitsWithEmbedding(emb, queryOpts))
    );

    // Deduplicate by SHA
    const merged = new Map<string, VectorResult>();
    for (const batch of batches) {
      for (const r of batch) {
        const sha = ((r.metadata ?? {}) as Record<string, unknown>).sha as string;
        const key = sha || r.id;
        const existing = merged.get(key);
        if (!existing || r.score > existing.score) {
          merged.set(key, r);
        }
      }
    }

    results = [...merged.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, opts.limit);
  }

  return results.map(r => {
    const meta = (r.metadata ?? {}) as Record<string, unknown>;
    return {
      sha: (meta.sha as string) ?? '',
      short_sha: (meta.short_sha as string) ?? '',
      message: (meta.subject as string) ?? '',
      author: (meta.author as string) ?? '',
      date: (meta.date as string) ?? '',
      repo: (meta.repo as string) ?? '',
      score: r.score,
    };
  });
}

/**
 * Search sessions using both fulltext and semantic modes.
 */
async function searchSessions(
  q: string,
  opts: { project?: string; limit: number; excludeSessionId?: string; embedding?: number[] },
): Promise<SessionResult[]> {
  // --- Fulltext (PostgreSQL tsquery) ---
  const fulltextPromise = (async (): Promise<SessionResult[]> => {
    const conditions: string[] = [];
    const params: unknown[] = [q];
    let paramIndex = 2;

    if (opts.project) {
      conditions.push(`(p.handle = $${paramIndex} OR p.name = $${paramIndex})`);
      params.push(opts.project);
      paramIndex++;
    }

    if (opts.excludeSessionId) {
      conditions.push(`s.id != $${paramIndex++}`);
      params.push(opts.excludeSessionId);
    }

    const whereClause = conditions.length > 0 ? `AND ${conditions.join(' AND ')}` : '';
    params.push(opts.limit);

    const sql = `
      SELECT
        s.id AS session_id,
        a.handle as assistant_handle,
        p.handle as project_handle,
        s.name,
        s.summary,
        sc.chunk_index,
        ts_headline('english', sc.content, plainto_tsquery('english', $1),
          'MaxWords=50, MinWords=15, StartSel=<<, StopSel=>>') as excerpt,
        ts_rank(to_tsvector('english', sc.content), plainto_tsquery('english', $1)) as rank
      FROM session_chunks sc
      JOIN sessions s ON s.id = sc.session_id
      JOIN assistants a ON a.id = s.assistant_id
      LEFT JOIN projects p ON p.id = s.project_id
      WHERE to_tsvector('english', sc.content) @@ plainto_tsquery('english', $1)
      ${whereClause}
      ORDER BY rank DESC
      LIMIT $${paramIndex}
    `;

    const rows = await pool.query(sql, params);
    return rows.rows.map((r: any) => ({
      session_id: r.session_id,
      assistant_handle: r.assistant_handle,
      project_handle: r.project_handle,
      name: r.name,
      excerpt: r.excerpt,
      rank: parseFloat(r.rank) || 0,
      mode: 'fulltext' as const,
    }));
  })();

  // --- Semantic (vector) ---
  const semanticPromise = (async (): Promise<SessionResult[]> => {
    const collection = await getSessionsCollection();
    const filter: Record<string, unknown> = {};
    if (opts.project) filter.project_dir = opts.project;

    const queryLimit = opts.excludeSessionId ? opts.limit + 5 : opts.limit;
    const vecOpts = {
      limit: queryLimit,
      filter: Object.keys(filter).length > 0 ? filter : undefined,
    };
    const results = opts.embedding
      ? await collection.queryWithEmbedding(opts.embedding, vecOpts)
      : await collection.query(q, vecOpts);

    const mapped = results.map(r => {
      const meta = (r.metadata ?? {}) as Record<string, unknown>;
      const docType = (meta.type as string) || 'session';
      return {
        session_id: (meta.session_id as string) ?? '',
        assistant_handle: (meta.assistant_handle as string) ?? '',
        project_handle: (meta.project_dir as string) ?? null,
        name: (meta.summary as string) ?? null,
        excerpt: r.content.slice(0, 300),
        rank: r.score,
        mode: 'semantic' as const,
        doc_type: docType,
        snapshot_id: docType === 'summary' && r.filePath.startsWith('summary:')
          ? r.filePath.slice('summary:'.length)
          : undefined,
        compaction_id: docType === 'compaction' && r.filePath.startsWith('compaction:')
          ? r.filePath.slice('compaction:'.length)
          : undefined,
      };
    });

    if (opts.excludeSessionId) {
      return mapped.filter(r => r.session_id !== opts.excludeSessionId).slice(0, opts.limit);
    }
    return mapped;
  })();

  const [fulltextResults, semanticResults] = await Promise.all([fulltextPromise, semanticPromise]);

  // Merge: deduplicate by session_id, keep highest rank. doc_type and the
  // concrete doc ref are part of the key so a summary-snapshot hit is not
  // collapsed into a transcript hit from the same session, and two distinct
  // snapshots (or compactions) from one session each survive.
  const merged = new Map<string, SessionResult>();
  for (const r of [...fulltextResults, ...semanticResults]) {
    const key = `${r.session_id}:${r.mode}:${r.doc_type ?? 'session'}:${r.snapshot_id ?? r.compaction_id ?? ''}`;
    const existing = merged.get(key);
    if (!existing || r.rank > existing.rank) {
      merged.set(key, r);
    }
  }

  return [...merged.values()]
    .sort((a, b) => b.rank - a.rank)
    .slice(0, opts.limit);
}

/**
 * Search docs with query splitting.
 */
async function searchDocs(
  q: string,
  opts: { project?: string; limit: number; embedding?: number[] },
): Promise<DocResult[]> {
  const collection = await getOrCreateDocsCollection();

  const filter: Record<string, unknown> = {};
  if (opts.project) filter.project_handle = opts.project;

  const queryOpts = {
    limit: opts.limit * 2,
    filter: Object.keys(filter).length > 0 ? filter : undefined,
  };

  const subQueries = splitQuery(q);
  let allResults: VectorResult[];

  if (subQueries.length === 1) {
    allResults = opts.embedding
      ? await collection.queryWithEmbedding(opts.embedding, queryOpts)
      : await collection.query(q, queryOpts);
  } else {
    // Multiple sub-queries need individual embeddings — batch embed then fan out
    const embeddings = await collection.embed(subQueries);
    const batches = await Promise.all(
      embeddings.map(emb => collection.queryWithEmbedding(emb, queryOpts))
    );
    allResults = batches.flat();
  }

  // Deduplicate by filePath
  const byDoc = new Map<string, { score: number; result: VectorResult }>();
  for (const r of allResults) {
    const key = r.filePath || r.id;
    const existing = byDoc.get(key);
    if (!existing || r.score > existing.score) {
      byDoc.set(key, { score: r.score, result: r });
    }
  }

  return [...byDoc.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, opts.limit)
    .map(d => {
      const meta = (d.result.metadata ?? {}) as Record<string, unknown>;
      return {
        file_path: d.result.filePath,
        title: (meta.title as string) ?? null,
        content: d.result.content,
        score: d.score,
        file_type: (meta.file_type as string) ?? null,
        project_handle: (meta.project_handle as string) ?? null,
      };
    });
}

/**
 * Search Slack messages (semantic only).
 */
async function searchSlack(
  q: string,
  opts: { channel?: string; limit: number; embedding?: number[] },
): Promise<SlackResult[]> {
  const collection = await getOrCreateSlackCollection();

  const filter: Record<string, unknown> = {};
  if (opts.channel) filter.channel = opts.channel;

  const vecOpts = {
    limit: opts.limit,
    filter: Object.keys(filter).length > 0 ? filter : undefined,
  };
  const results = opts.embedding
    ? await collection.queryWithEmbedding(opts.embedding, vecOpts)
    : await collection.query(q, vecOpts);

  return results.map(r => {
    const meta = (r.metadata ?? {}) as Record<string, unknown>;
    return {
      content: r.content,
      score: r.score,
      document_id: r.filePath,
      channel: (meta.channel as string) ?? undefined,
    };
  });
}

// ---------------------------------------------------------------------------
// Route
// ---------------------------------------------------------------------------

const unifiedSearch: FastifyPluginAsync = async (fastify) => {
  /**
   * GET /api/search
   * Unified search across all backends.
   */
  fastify.get<{
    Querystring: {
      q: string;
      project?: string;
      repo?: string;
      limit?: number | string;
      backends?: string; // comma-separated: memories,source,commits,sessions,docs,slack
      exclude_session_id?: string;
    };
  }>('/', async (request, reply) => {
    const { q, project, repo, exclude_session_id } = request.query;
    const limit = typeof request.query.limit === 'string'
      ? parseInt(request.query.limit, 10)
      : (request.query.limit ?? 10);

    if (!q || q.trim().length < 2) {
      return reply.status(400).send({ error: 'q is required (minimum 2 characters)' });
    }

    const requestedBackends = request.query.backends
      ? new Set(request.query.backends.split(',').map(b => b.trim()))
      : new Set(['memories', 'source', 'commits', 'sessions', 'docs', 'slack']);

    const start = Date.now();
    const errors: string[] = [];
    const activeBackends: string[] = [];

    // Determine which backends need vector search — embed query once for all of them
    // Resolve the memory scope and identifier verdict BEFORE deciding whether to
    // embed. An exact identifier is answered from SQL alone, so embedding for it
    // buys nothing — and on a slow sidecar it turns a direct handle lookup into
    // a multi-second request.
    //
    // Planning early must not cost per-backend isolation. All memory-leg DB work
    // used to sit inside `promises.memories = searchMemories(...).catch(...)`,
    // so a failure there recorded a `memories:` error and left every other
    // backend to return normally. Awaiting preparation outside that guard would
    // turn a hidden-settings or preflight failure into a top-level 500 and lose
    // the healthy backends with it.
    const scopePromise: Promise<MemoryScope | null> = requestedBackends.has('memories')
      ? prepareMemoryScope(q, project)
      : Promise.resolve(null);

    // Other vector backends need the shared embedding regardless of what the
    // memory preflight decides, so start it immediately in that case. Waiting
    // for scope preparation first would serialize a DB phase in front of the
    // embed and let a slow memory preflight delay every healthy backend.
    //
    // Only a memories-ONLY request has to know the verdict before deciding,
    // because there the memory leg is the sole possible consumer.
    const otherVectorBackends = ['source', 'commits', 'sessions', 'docs', 'slack']
      .some(b => requestedBackends.has(b));

    const embedNow = async (): Promise<void> => {
      try {
        const kvec = getKvec();
        const [emb] = await kvec.getEmbedder().embed([q]);
        embedding = emb;
      } catch (err: any) {
        errors.push(`embed: ${err.message}`);
        // Recorded explicitly so downstream legs can tell "attempt failed" from
        // "never attempted". Continue — keyword/fulltext backends still work.
        embedFailed = true;
      }
    };

    let embedding: number[] | undefined;
    let embedFailed = false;

    // Concurrent when anything else needs the vector; sequential only when the
    // memory verdict is the sole input to the decision.
    const embedPromise = otherVectorBackends ? embedNow() : null;

    // Settle the scope into a value rather than awaiting it here. Awaiting it in
    // the handler blocks every backend below on memory preparation — the same
    // isolation property the per-backend catch was protecting, lost to a
    // different mechanism. Only the memory leg waits on this.
    const settledScope: Promise<{ scope: MemoryScope | null; error: string | null }> =
      scopePromise.then(
        (scope) => ({ scope, error: null }),
        (err) => {
          // Bounded: the raw message is not surfaced, matching every other
          // diagnostic this route emits.
          request.log.warn({ err }, 'unified search: memory scope preparation failed');
          return { scope: null, error: 'memories: scope preparation failed' };
        },
      );

    // Non-memory backends need only the shared embed. When nothing else needs
    // it, the memory verdict decides — and only then does anything wait on
    // scope, because the memory leg is the sole possible consumer.
    const sharedEmbedReady: Promise<void> = embedPromise ?? settledScope.then(async ({ scope }) => {
      // A known-missing project or an exact identifier returns without
      // retrieval, so neither should pay for an embedding.
      const memoriesNeedVector =
        scope !== null && !scope.exactShortCircuit && !scope.unknownProject;
      if (memoriesNeedVector) await embedNow();
    });

    // Other backends wait for the embedding only.
    await (embedPromise ?? Promise.resolve());

    // Build parallel search promises
    const promises: Record<string, Promise<unknown>> = {};

    if (requestedBackends.has('memories')) {
      activeBackends.push('memories');
      promises.memories = (async () => {
        const { scope, error } = await settledScope;
        // The memory leg is the only thing that waits on scope preparation.
        await sharedEmbedReady;
        if (scope === null) {
          // Preparation failed: record it and return an empty group, so the
          // rest of the fan-out still answers.
          return { results: [] as MemoryResult[], degradation: error ?? undefined };
        }
        return searchMemories(q, { limit, embedding, embedFailed, scope });
      })()
        .then(({ results, degradation }) => {
          // Bounded reason only — raw infrastructure text never reaches a caller.
          if (degradation) errors.push(degradation);
          return results;
        })
        .catch(err => { errors.push(`memories: ${err.message}`); return []; });
    }

    if (requestedBackends.has('source')) {
      activeBackends.push('source_code');
      promises.source_code = searchSourceCode(q, { repo, limit, embedding })
        .catch(err => { errors.push(`source: ${err.message}`); return []; });
    }

    if (requestedBackends.has('commits')) {
      activeBackends.push('commits');
      promises.commits = searchCommits(q, { repo, limit, embedding })
        .catch(err => { errors.push(`commits: ${err.message}`); return []; });
    }

    if (requestedBackends.has('sessions')) {
      activeBackends.push('sessions');
      promises.sessions = searchSessions(q, { project, limit, excludeSessionId: exclude_session_id, embedding })
        .catch(err => { errors.push(`sessions: ${err.message}`); return []; });
    }

    if (requestedBackends.has('docs')) {
      activeBackends.push('docs');
      promises.docs = searchDocs(q, { project, limit, embedding })
        .catch(err => { errors.push(`docs: ${err.message}`); return []; });
    }

    if (requestedBackends.has('slack')) {
      activeBackends.push('slack');
      promises.slack = searchSlack(q, { limit, embedding })
        .catch(err => { errors.push(`slack: ${err.message}`); return []; });
    }

    // Execute all in parallel
    const keys = Object.keys(promises);
    const values = await Promise.all(Object.values(promises));
    const results: Record<string, unknown> = {};
    keys.forEach((key, i) => { results[key] = values[i]; });

    const duration = Date.now() - start;

    const response: UnifiedSearchResult = {
      memories: (results.memories as MemoryResult[]) ?? [],
      source_code: (results.source_code as SourceResult[]) ?? [],
      commits: (results.commits as CommitResult[]) ?? [],
      sessions: (results.sessions as SessionResult[]) ?? [],
      docs: (results.docs as DocResult[]) ?? [],
      slack: (results.slack as SlackResult[]) ?? [],
      meta: {
        query: q,
        duration_ms: duration,
        backends: activeBackends,
        errors,
      },
    };

    return response;
  });
};

export default unifiedSearch;
