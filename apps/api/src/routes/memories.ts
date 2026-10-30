import { FastifyPluginAsync } from 'fastify';
import { createHash } from 'crypto';
import { getClient, query } from '../db/client';
import { Memory, Comment, MemorySearchParams, SearchMode, CompactMemory, TagRef } from '../types';
import { resolveProject } from './projects';
import { generateExcerpt } from '../utils/excerpt';
import { SYNC_FLAGS_SELECT } from '../utils/sync-eligibility';
import { isUuid, isPartialUuid, resolvePartialMemoryId } from '../utils/uuid';
import {
  checkGoogleStatus,
  fetchGoogleDoc,
  fetchDocComments,
  findAnchorContext,
  capAnchorText,
  GoogleComment,
  parseGoogleDocId,
  localizeDocImages,
  deleteMemoryFiles,
} from '../services/google';
import { getCurrentSnapshot } from '../services/snapshots';
import { buildCaseBoostPattern, normalizeWebsearchQuery } from '../utils/search-query';
import {
  hybridMemorySearch,
  shouldShortCircuitForIdentifier,
  exactIdentifierSearchMeta,
  SemanticModeUnavailableError,
  CANDIDATE_DEPTH,
  type ExecutedMode,
  type SearchMeta,
} from '../services/hybrid-memory-search';
import { getMemoriesCollection } from '../services/kvec-service';
import {
  caseBoostExpr as buildCaseBoostExpr,
  titlePrefixBonusExpr,
  titlePrefixToken,
  matchSourceUnions,
  countSourceUnions,
  identifierMatchUnion,
  identifierCountUnion,
  identifierTierExpr,
  identifierBonusExpr,
  authorityModifierExpr,
  normalizeIdentifier,
  isUuidLike,
  buildFallbackPlan,
  outerFilterConditions,
  externalUrlFilterCondition,
  normalizeExternalUrlForSearch,
  shouldExpandSparseStrictQuery,
  FALLBACK_RANK_FACTOR,
} from '../utils/memory-search-sql';
import { getHiddenProjectHandles } from '../utils/hidden-projects';

function computeContentHash(content: string): string {
  return createHash('sha256').update(content).digest('hex').slice(0, 16);
}

interface GlobalMemorySearchParams extends MemorySearchParams {
  project_id?: string; // Single UUID or comma-separated UUIDs
  project_name?: string;
  project_handle?: string;
}

const memoryRoutes: FastifyPluginAsync = async (fastify) => {
  // GET a single memory by UUID (global)
  fastify.get('/:memoryId', async (request, reply) => {
    let { memoryId } = request.params as { memoryId: string };
    const { comments: includeComments } = request.query as { comments?: string };
    if (!isUuid(memoryId)) {
      if (isPartialUuid(memoryId)) {
        const resolved = await resolvePartialMemoryId(memoryId);
        if (!resolved) {
          return reply.code(404).send({ error: 'No unique memory found for partial UUID' });
        }
        memoryId = resolved;
      } else {
        return reply.code(400).send({ error: 'memoryId must be a UUID' });
      }
    }

    const rows = await query<Memory & { type: string; parent_type?: string; parent_type_id?: string; status?: string; project_handle: string; project_name: string }>(
      `SELECT m.id, m.project_id, m.handle, m.title, m.content, m.memory_type_id, m.status_id,
              m.status_updated_at, m.created_at, m.updated_at,
              mt.name as type, mt_parent.name as parent_type, mt_parent.id as parent_type_id,
              mts.status_value as status,
              p.handle as project_handle, p.display_name as project_name
       FROM memories m
       INNER JOIN memory_types mt ON m.memory_type_id = mt.id
       LEFT JOIN memory_types mt_parent ON mt.parent_id = mt_parent.id
       INNER JOIN projects p ON m.project_id = p.id
       LEFT JOIN memory_type_statuses mts ON m.status_id = mts.id
       WHERE m.id = $1`,
      [memoryId]
    );

    if (rows.length === 0) {
      return reply.code(404).send({ error: 'Memory not found' });
    }

    // Fetch all metadata for this memory
    const metadataRows = await query<{ field: string; value: string }>(
      `SELECT md.field, mm.value
       FROM memory_metadata mm
       INNER JOIN metadata md ON mm.metadata_id = md.id
       WHERE mm.memory_id = $1`,
      [memoryId]
    );
    const metadata: Record<string, string> = {};
    for (const row of metadataRows) {
      metadata[row.field] = row.value;
    }

    const memory: any = {
      ...rows[0],
      is_pinned: metadata['is-pinned'] === 'true',
      metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
    };

    if (includeComments === 'true') {
      const includeResolved = (request.query as any).include_resolved !== 'false';
      const statusFilter = includeResolved ? '' : "AND status != 'resolved'";
      memory.comments = await query<Comment>(
        `SELECT * FROM comments WHERE entity_type = 'memory' AND entity_id = $1 ${statusFilter} ORDER BY created_at ASC`,
        [memoryId]
      );
    }

    return { memory };
  });
  // Global memory search - supports cross-project search
  fastify.get('/', async (request, reply) => {
    const { type, tag, status, q, search_mode, sort, order, limit, offset, project_id, project_name, project_handle, compact, created_after, created_before, tz, external_url } = request.query as (GlobalMemorySearchParams & { handle?: string; name?: string }) & { q?: string };
    const includeHidden = (request.query as { includeHidden?: string }).includeHidden;
    // Default to UTC if no timezone provided
    const timezone = tz || 'UTC';
    const rq = request.query as any;
    const filterHandle: string | undefined = rq.handle;
    const filterName: string | undefined = rq.name;
    const externalUrlFilter = external_url?.trim()
      ? normalizeExternalUrlForSearch(external_url)
      : undefined;
    const pinnedFilter: string | undefined = rq.pinned;

    // id_prefix: resolve memories by a leading slice of their UUID. Agents often
    // paste a short prefix (e.g. "019eac9b") rather than the full id. Normalized
    // to lowercase hex; dashes are allowed and stripped for the length check but
    // preserved for the LIKE match against m.id::text.
    const idPrefixRaw: string | undefined = rq.id_prefix;
    let idPrefix: string | undefined;
    if (idPrefixRaw !== undefined) {
      const trimmed = String(idPrefixRaw).trim().toLowerCase();
      if (!/^[0-9a-f-]+$/.test(trimmed) || trimmed.replace(/-/g, '').length < 4) {
        return reply.code(400).send({
          error: 'id_prefix must be at least 4 hex characters (dashes allowed)',
        });
      }
      idPrefix = trimmed;
    }
    const syncedClaudeFilter: string | undefined = rq.synced_claude;
    const syncedCodexFilter: string | undefined = rq.synced_codex;
    // Minimum content length, for finding memories big enough to be worth
    // condensing. Non-numeric or non-positive values are ignored rather than
    // erroring, matching how the other optional filters behave.
    const minLengthRaw = Number(rq.min_length);
    const minLength: number | null =
      Number.isFinite(minLengthRaw) && minLengthRaw > 0 ? Math.floor(minLengthRaw) : null;
    const mode: SearchMode = search_mode || 'all';

    // Retrieval strategy. Orthogonal to search_mode, which selects which FIELDS
    // the lexical strategy searches:
    //   mode        -> keyword | semantic | hybrid   (how we retrieve)
    //   search_mode -> all | content | tags          (what lexical looks at)
    // Omitting mode stays keyword, so existing callers are unaffected.
    const retrievalRaw: string | undefined = rq.mode;
    let retrievalMode: ExecutedMode = 'keyword';
    if (retrievalRaw !== undefined) {
      if (!['keyword', 'semantic', 'hybrid'].includes(retrievalRaw)) {
        return reply.code(400).send({
          error: "mode must be one of 'keyword', 'semantic', 'hybrid'",
        });
      }
      retrievalMode = retrievalRaw as ExecutedMode;
    }
    const wantsSemantic = retrievalMode === 'semantic' || retrievalMode === 'hybrid';

    if (wantsSemantic) {
      // Each of these would silently return something other than what was
      // asked for, which is worse than refusing.
      if (!q || !q.trim()) {
        return reply.code(400).send({ error: `q is required for mode '${retrievalMode}'` });
      }
      if (mode === 'tags') {
        // Semantic retrieval searches content embeddings, not tag names, so
        // this combination would quietly execute keyword-only.
        return reply.code(400).send({
          error: `search_mode 'tags' cannot be combined with mode '${retrievalMode}'`,
        });
      }
      if (sort && sort !== 'relevance') {
        // Fused results have no meaningful non-relevance order; honoring the
        // sort would discard the retrieval the caller asked for.
        return reply.code(400).send({
          error: `sort '${sort}' cannot be combined with mode '${retrievalMode}'`,
        });
      }
    }

    // Parse pagination parameters
    const limitNum = parseInt(limit || '20', 10);
    const offsetNum = parseInt(offset || '0', 10);

    // Sorting parameters
    const isSearching = !!(q && q.trim());
    const sortKey = ((): 'relevance' | 'updated_at' | 'created_at' | 'title' | 'slide_order' => {
      if (isSearching) return (sort as any) || 'relevance';
      return (sort as any) || 'updated_at';
    })();
    const orderKey = ((): 'asc' | 'desc' => {
      if (sortKey === 'relevance') return 'desc'; // ignored in ORDER BY selection below
      if (!order) {
        if (sortKey === 'title') return 'asc';
        return 'desc';
      }
      return (order.toLowerCase() === 'asc' ? 'asc' : 'desc');
    })();
    const slideOrderExpr = `(
        SELECT CASE WHEN mm_slide.value ~ '^[0-9]+$' THEN mm_slide.value::numeric END
        FROM memory_metadata mm_slide
        JOIN metadata md_slide ON md_slide.id = mm_slide.metadata_id
        WHERE mm_slide.memory_id = m.id AND md_slide.field = 'slide-order'
      )`;

    // Resolve project if provided (UUID-only for project_id; name/handle via dedicated params)
    // project_id supports comma-separated UUIDs for multi-project filtering
    let resolvedProjectIds: string[] | undefined;
    if (project_id) {
      const ids = project_id.split(',').map(id => id.trim()).filter(Boolean);
      for (const id of ids) {
        if (!isUuid(id)) {
          return reply.code(400).send({ error: 'project_id must be a UUID' });
        }
      }
      resolvedProjectIds = ids;
    } else if (project_handle) {
      const projects = await query<{ id: string }>('SELECT id FROM projects WHERE handle = $1', [project_handle.toLowerCase()]);
      if (projects.length === 0) {
        return reply.code(404).send({ error: 'Project not found' });
      }
      resolvedProjectIds = [projects[0].id];
    } else if (project_name) {
      const projects = await query<{ id: string }>('SELECT id FROM projects WHERE LOWER(name) = LOWER($1)', [project_name]);
      if (projects.length === 0) {
        return reply.code(404).send({ error: 'Project not found' });
      }
      resolvedProjectIds = [projects[0].id];
    }

    // Resolve hidden project IDs once (used in both search and non-search paths)
    let hiddenProjectIds: string[] = [];
    if (includeHidden !== 'true') {
      const hiddenHandles = await getHiddenProjectHandles();
      if (hiddenHandles.length > 0) {
        const rows = await query<{ id: string }>(
          'SELECT id FROM projects WHERE handle = ANY($1)',
          [hiddenHandles]
        );
        hiddenProjectIds = rows.map(r => r.id);
      }
    }

    let sql: string;
    const params: any[] = [];
    // The lexical LIMIT/OFFSET. Fused modes need the full candidate window at
    // offset 0; keyword mode — and an exact-identifier request, which serves
    // the keyword result set unchanged — needs the requested page. The exact
    // decision is not known until the preflight runs, so these are mutable and
    // the SQL reads them lazily through a placeholder parameter.
    let lexicalLimit = wantsSemantic ? CANDIDATE_DEPTH : limitNum;
    let lexicalOffset = wantsSemantic ? 0 : offsetNum;
    /** Position of the LIMIT/OFFSET pair in `params`, filled in at run time. */
    let lexicalPageParamIndex = -1;
    // Set inside the search branch; consumed by the zero-result fallback below.
    let fallbackFilterClause: string | null = null;
    let fallbackFilterParams: any[] = [];

    // If search query is provided, use full-text search
    if (q && q.trim()) {
      // Rewrite literal `NOT word` to `-word` so websearch_to_tsquery honors it.
      const searchText = normalizeWebsearchQuery(q);
      // Build search conditions for CTE
      const searchConditions: string[] = [];
      let paramIndex = 1;

      // Optional project filter (supports multiple project IDs)
      if (resolvedProjectIds && resolvedProjectIds.length > 0) {
        searchConditions.push(`m.project_id = ANY($${paramIndex})`);
        params.push(resolvedProjectIds);
        paramIndex++;
      }

      // Exclude memories from hidden projects
      if (hiddenProjectIds.length > 0) {
        searchConditions.push(`m.project_id <> ALL($${paramIndex})`);
        params.push(hiddenProjectIds);
        paramIndex++;
      }

      let memoryTypeId: string | undefined;

      // Convert type name to memory_type_id for filtering
      if (type) {
        const typeResult = await query<{ id: string; is_parent_type: boolean }>(
          'SELECT id, is_parent_type FROM memory_types WHERE name = $1',
          [type]
        );
        if (typeResult.length === 0) {
          return reply.code(400).send({ error: `Invalid memory type: ${type}` });
        }

        memoryTypeId = typeResult[0].id;
        if (typeResult[0].is_parent_type) {
          const familyResult = await query<{ id: string }>(
            'SELECT id FROM memory_types WHERE id = $1 OR parent_id = $1',
            [memoryTypeId]
          );
          const familyIds = familyResult.map(r => r.id);
          searchConditions.push(`m.memory_type_id = ANY($${paramIndex})`);
          params.push(familyIds);
          paramIndex++;
        } else {
          searchConditions.push(`m.memory_type_id = $${paramIndex}`);
          params.push(memoryTypeId);
          paramIndex++;
        }
      }

      // Convert status value to status_id for filtering
      if (status) {
        // Need memory type to look up correct status
        if (!memoryTypeId && !type) {
          return reply.code(400).send({ error: 'type is required when filtering by status' });
        }

        if (memoryTypeId) {
          const statusResult = await query<{ id: string }>(
            `SELECT mts.id FROM memory_type_statuses mts
             WHERE mts.status_value = $1
               AND (mts.memory_type_id = $2
                    OR mts.memory_type_id = (SELECT parent_id FROM memory_types WHERE id = $2))
             LIMIT 1`,
            [status, memoryTypeId]
          );
          if (statusResult.length === 0) {
            return reply.code(400).send({ error: `Invalid status '${status}' for memory type '${type}'` });
          }
          searchConditions.push(`m.status_id = $${paramIndex}`);
          params.push(statusResult[0].id);
          paramIndex++;
        }
      }

      // Date filtering (convert UTC to user's timezone for comparison)
      if (created_after) {
        searchConditions.push(`(m.created_at AT TIME ZONE $${paramIndex})::date >= $${paramIndex + 1}::date`);
        params.push(timezone, created_after);
        paramIndex += 2;
      }
      if (created_before) {
        searchConditions.push(`(m.created_at AT TIME ZONE $${paramIndex})::date <= $${paramIndex + 1}::date`);
        params.push(timezone, created_before);
        paramIndex += 2;
      }

      // Pinned filter for search path
      if (pinnedFilter === 'true') {
        searchConditions.push(`EXISTS (SELECT 1 FROM memory_metadata mm_pin JOIN metadata md_pin ON mm_pin.metadata_id = md_pin.id WHERE mm_pin.memory_id = m.id AND md_pin.field = 'is-pinned' AND mm_pin.value = 'true')`);
      } else if (pinnedFilter === 'false') {
        searchConditions.push(`NOT EXISTS (SELECT 1 FROM memory_metadata mm_pin JOIN metadata md_pin ON mm_pin.metadata_id = md_pin.id WHERE mm_pin.memory_id = m.id AND md_pin.field = 'is-pinned' AND mm_pin.value = 'true')`);
      }

      // Sync filters (search path): Codex = opt-in flag set; Claude = syncable type not opted out.
      if (syncedCodexFilter === 'true') {
        searchConditions.push(`EXISTS (SELECT 1 FROM memory_metadata mm_cx JOIN metadata md_cx ON mm_cx.metadata_id = md_cx.id WHERE mm_cx.memory_id = m.id AND md_cx.field = 'sync_to_codex' AND mm_cx.value = 'true')`);
      }
      if (syncedClaudeFilter === 'true') {
        searchConditions.push(`m.memory_type_id IN (SELECT id FROM memory_types WHERE name IN ('assistant-rule', 'commands', 'context', 'pattern')) AND NOT EXISTS (SELECT 1 FROM memory_metadata mm_cl JOIN metadata md_cl ON mm_cl.metadata_id = md_cl.id WHERE mm_cl.memory_id = m.id AND md_cl.field = 'sync_to_claude' AND mm_cl.value = 'false')`);
      }
      if (minLength !== null) {
        searchConditions.push(`LENGTH(m.content) >= ${minLength}`);
      }
      // id_prefix narrows to memories whose UUID starts with the given hex
      // slice. It was previously honored only on the non-search branch, so
      // passing q together with id_prefix silently ignored the prefix. Applying
      // it here puts it in the shared filter snapshot, which reaches the strict
      // match branches and the zero-result fallback. The zero-row recount below
      // reuses that same snapshot, and the non-search count mirrors it
      // separately.
      //
      // It is a FILTER, not an identifier tier: 4+ hex characters can match
      // several memories, so it narrows candidates rather than resolving one.
      if (idPrefix) {
        // paramIndex is tracked separately from params.length here; the search
        // text is placed at paramIndex below, so this must advance it too.
        searchConditions.push(`m.id::text LIKE $${paramIndex}`);
        params.push(idPrefix + '%');
        paramIndex++;
      }

      const searchWhereClause = searchConditions.length > 0 ? searchConditions.join(' AND ') + ' AND ' : '';
      // Snapshot scope/filter state for the zero-result fallback. Re-resolving
      // filters there previously dropped hidden-project exclusion, date bounds,
      // pinned, sync flags, min_length, and knowledge-family expansion, so a
      // fallback could return rows the strict pass had filtered out.
      fallbackFilterClause = searchWhereClause;
      fallbackFilterParams = params.slice();

      // Push q parameter (used for tsquery and tag LIKE)
      params.push(searchText);
      const searchParamIndex = paramIndex;
      const searchQuery = `websearch_to_tsquery('english', $${searchParamIndex})`;
      const tagSearchPattern = `$${searchParamIndex}`;

      // Case-sensitive boost: when the user's query contains uppercase tokens,
      // multiply the rank for rows whose title/content/handle contains those
      // tokens with exact case. Preserves existing behavior for all-lowercase
      // queries (no regex push, no boost).
      const casePattern = buildCaseBoostPattern(searchText);
      let caseBoostParamIndex: number | null = null;
      if (casePattern) {
        params.push(casePattern);
        caseBoostParamIndex = params.length;
      }
      const caseBoostExpr = buildCaseBoostExpr(caseBoostParamIndex);

      // Title starts-with bonus: when the first alphanumeric token of the query
      // (>= 3 chars) matches the start of a memory's title, add a flat boost.
      // Handles common "Decision: X" / "Bug: Y" prefixed titles that otherwise
      // lose to content-dense matches under ts_rank_cd.
      const firstToken = titlePrefixToken(searchText);
      let titlePrefixParamIndex: number | null = null;
      if (firstToken) {
        params.push(firstToken + '%');
        titlePrefixParamIndex = params.length;
      }
      const titleBonusExpr = titlePrefixBonusExpr(titlePrefixParamIndex);

      // Identifier retrieval: a normalized handle (and a UUID, when the query
      // looks like one) is a deterministic lookup, ordered ahead of relevance.
      // tags-only mode searches tag names, not identifiers. Leaving the tier
      // and bonus active there let a coincidental handle overlap reorder a
      // tag search whose identifier branch is deliberately excluded.
      // Parameters are pushed ONLY when referenced: an unused placeholder makes
      // Postgres fail with "could not determine data type of parameter".
      const identifiersApply = mode !== 'tags';
      let normalizedParam = '';
      let uuidParam: string | null = null;
      if (identifiersApply) {
        params.push(normalizeIdentifier(q));
        normalizedParam = `$${params.length}`;
        if (isUuidLike(q)) {
          params.push(String(q).trim());
          uuidParam = `$${params.length}`;
        }
      }
      const tierExpr = identifiersApply
        ? identifierTierExpr({ normalizedParam, uuidParam })
        : String(0);
      const identifierBonus = identifiersApply
        ? identifierBonusExpr({ normalizedParam, uuidParam })
        : '';

      // Match sources come from the shared builder so both search routes stay
      // in lockstep — see utils/memory-search-sql.ts.
      const cteUnions = matchSourceUnions({
        whereClause: searchWhereClause,
        searchQuery,
        tagPattern: tagSearchPattern,
        mode,
      });
      if (mode === 'all' || mode === 'content') {
        cteUnions.push(identifierMatchUnion({ whereClause: searchWhereClause, normalizedParam, uuidParam }));
      }

      sql = `
        WITH matching_memories AS (
          ${cteUnions.join(' UNION ')}
        )
        SELECT
          m.id, m.project_id, m.handle, m.title, m.content, m.memory_type_id, m.status_id,
          m.status_updated_at, m.created_at, m.updated_at,
          mt.name as type,
          mt_parent.name as parent_type,
          mt_parent.id as parent_type_id,
          mts.status_value as status,
          p.handle as project_handle,
          p.display_name as project_name,
          ((MAX(mm.rank) ${caseBoostExpr} ${titleBonusExpr} ${identifierBonus}) * ${authorityModifierExpr()}) AS search_rank,
          ${tierExpr} AS identifier_tier,
          COUNT(*) OVER() AS total_count,
          (SELECT mm_p.value FROM memory_metadata mm_p JOIN metadata md_p ON mm_p.metadata_id = md_p.id WHERE mm_p.memory_id = m.id AND md_p.field = 'is-pinned') AS is_pinned_raw,
          EXISTS(SELECT 1 FROM memory_metadata mm_s JOIN metadata md_s ON mm_s.metadata_id = md_s.id WHERE mm_s.memory_id = m.id AND md_s.field = 'seed-path') AS is_seeded_raw,
          ${SYNC_FLAGS_SELECT}
        FROM memories m
        INNER JOIN matching_memories mm ON m.id = mm.id
        INNER JOIN memory_types mt ON m.memory_type_id = mt.id
        LEFT JOIN memory_types mt_parent ON mt.parent_id = mt_parent.id
        INNER JOIN projects p ON m.project_id = p.id
        LEFT JOIN memory_type_statuses mts ON m.status_id = mts.id
      `;

      // tag / handle / name, via the same helper the fallback and recount use.
      //
      // These were appended as raw SQL with the join target chosen by testing
      // the query text for /\n\s*WHERE\s/. That regex matches the WHERE inside
      // the ranking CTE, so ` AND m.handle = $n` was appended to an outer SELECT
      // that has no WHERE of its own — and the filter was silently dropped. A
      // handle filter combined with q returned the entire unfiltered result set.
      const searchOuter = outerFilterConditions(
        { tag, handle: filterHandle, name: filterName, externalUrl: externalUrlFilter },
        params.length + 1,
      );
      if (searchOuter.conditions.length > 0) {
        sql += ` WHERE ${searchOuter.conditions.join(' AND ')}`;
        params.push(...searchOuter.params);
      }

      sql += `
        GROUP BY m.id, m.project_id, m.handle, m.title, m.content, m.memory_type_id, m.status_id,
                 m.status_updated_at, m.created_at, m.updated_at, mt.name, mt_parent.name, mt_parent.id, mts.status_value,
                 p.handle, p.display_name
        ${sortKey === 'relevance'
          ? `ORDER BY identifier_tier DESC, search_rank DESC, m.updated_at DESC, m.id ASC`
          : sortKey === 'updated_at'
            ? `ORDER BY m.updated_at ${orderKey.toUpperCase()}, m.id ASC`
            : sortKey === 'created_at'
              ? `ORDER BY m.created_at ${orderKey.toUpperCase()}, m.id ASC`
              : sortKey === 'slide_order'
                ? `ORDER BY ${slideOrderExpr} ${orderKey.toUpperCase()} NULLS LAST, m.created_at ASC, m.id ASC`
                : `ORDER BY m.title ${orderKey.toUpperCase()}, m.id ASC`}
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}
      `;
      // Hybrid and semantic modes fuse a fixed candidate window from both
      // sources, so the lexical leg must fetch that window rather than one
      // page. Fetching offset+limit here would let a dual-source candidate
      // first seen on a later page outrank results already shown on an
      // earlier one.
      // Values are filled in at execution time, after the exact-identifier
      // decision is known — see runLexicalPass.
      params.push(null, null);
      lexicalPageParamIndex = params.length - 2;
    } else {
      // No search - use regular query with pagination
      const conditions: string[] = [];
      let memoryTypeId: string | undefined;

      if (tag) {
        conditions.push(`EXISTS (
          SELECT 1 FROM memory_tags mt
          INNER JOIN tags t ON mt.tag_id = t.id
          WHERE mt.memory_id = m.id AND t.name = $${params.length + 1}
        )`);
        params.push(tag);
      }

      // Optional project filter (supports multiple project IDs)
      if (resolvedProjectIds && resolvedProjectIds.length > 0) {
        conditions.push(`m.project_id = ANY($${params.length + 1})`);
        params.push(resolvedProjectIds);
      }

      // Exclude memories from hidden projects
      if (hiddenProjectIds.length > 0) {
        conditions.push(`m.project_id <> ALL($${params.length + 1})`);
        params.push(hiddenProjectIds);
      }

      if (filterHandle) {
        conditions.push(`m.handle = $${params.length + 1}`);
        params.push(filterHandle);
      }
      if (filterName) {
        conditions.push(`m.title = $${params.length + 1}`);
        params.push(filterName);
      }
      if (idPrefix) {
        conditions.push(`m.id::text LIKE $${params.length + 1}`);
        params.push(idPrefix + '%');
      }
      if (externalUrlFilter) {
        conditions.push(externalUrlFilterCondition(params.length + 1));
        params.push(externalUrlFilter);
      }

      // Convert type name to memory_type_id for filtering
      if (type) {
        const typeResult = await query<{ id: string; is_parent_type: boolean }>(
          'SELECT id, is_parent_type FROM memory_types WHERE name = $1',
          [type]
        );
        if (typeResult.length === 0) {
          return reply.code(400).send({ error: `Invalid memory type: ${type}` });
        }

        memoryTypeId = typeResult[0].id;
        if (typeResult[0].is_parent_type) {
          const familyResult = await query<{ id: string }>(
            'SELECT id FROM memory_types WHERE id = $1 OR parent_id = $1',
            [memoryTypeId]
          );
          const familyIds = familyResult.map(r => r.id);
          conditions.push(`m.memory_type_id = ANY($${params.length + 1})`);
          params.push(familyIds);
        } else {
          conditions.push(`m.memory_type_id = $${params.length + 1}`);
          params.push(memoryTypeId);
        }
      }

      // Convert status value to status_id for filtering
      if (status) {
        // Need memory type to look up correct status
        if (!memoryTypeId && !type) {
          return reply.code(400).send({ error: 'type is required when filtering by status' });
        }

        if (memoryTypeId) {
          const statusResult = await query<{ id: string }>(
            `SELECT mts.id FROM memory_type_statuses mts
             WHERE mts.status_value = $1
               AND (mts.memory_type_id = $2
                    OR mts.memory_type_id = (SELECT parent_id FROM memory_types WHERE id = $2))
             LIMIT 1`,
            [status, memoryTypeId]
          );
          if (statusResult.length === 0) {
            return reply.code(400).send({ error: `Invalid status '${status}' for memory type '${type}'` });
          }
          conditions.push(`m.status_id = $${params.length + 1}`);
          params.push(statusResult[0].id);
        }
      }

      // Date filtering (convert UTC to user's timezone for comparison)
      if (created_after) {
        conditions.push(`(m.created_at AT TIME ZONE $${params.length + 1})::date >= $${params.length + 2}::date`);
        params.push(timezone, created_after);
      }
      if (created_before) {
        conditions.push(`(m.created_at AT TIME ZONE $${params.length + 1})::date <= $${params.length + 2}::date`);
        params.push(timezone, created_before);
      }

      // Pinned filter for non-search path
      if (pinnedFilter === 'true') {
        conditions.push(`EXISTS (SELECT 1 FROM memory_metadata mm_pin JOIN metadata md_pin ON mm_pin.metadata_id = md_pin.id WHERE mm_pin.memory_id = m.id AND md_pin.field = 'is-pinned' AND mm_pin.value = 'true')`);
      } else if (pinnedFilter === 'false') {
        conditions.push(`NOT EXISTS (SELECT 1 FROM memory_metadata mm_pin JOIN metadata md_pin ON mm_pin.metadata_id = md_pin.id WHERE mm_pin.memory_id = m.id AND md_pin.field = 'is-pinned' AND mm_pin.value = 'true')`);
      }

      // Sync filters (non-search path): Codex = opt-in flag set; Claude = syncable type not opted out.
      if (syncedCodexFilter === 'true') {
        conditions.push(`EXISTS (SELECT 1 FROM memory_metadata mm_cx JOIN metadata md_cx ON mm_cx.metadata_id = md_cx.id WHERE mm_cx.memory_id = m.id AND md_cx.field = 'sync_to_codex' AND mm_cx.value = 'true')`);
      }
      if (syncedClaudeFilter === 'true') {
        conditions.push(`m.memory_type_id IN (SELECT id FROM memory_types WHERE name IN ('assistant-rule', 'commands', 'context', 'pattern')) AND NOT EXISTS (SELECT 1 FROM memory_metadata mm_cl JOIN metadata md_cl ON mm_cl.metadata_id = md_cl.id WHERE mm_cl.memory_id = m.id AND md_cl.field = 'sync_to_claude' AND mm_cl.value = 'false')`);
      }
      if (minLength !== null) {
        conditions.push(`LENGTH(m.content) >= ${minLength}`);
      }

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

      sql = `
        WITH total AS (
          SELECT COUNT(*) as cnt
          FROM memories m
          INNER JOIN memory_types mt ON m.memory_type_id = mt.id
          LEFT JOIN memory_type_statuses mts ON m.status_id = mts.id
          ${whereClause}
        )
        SELECT m.id, m.project_id, m.handle, m.title, m.content, m.memory_type_id, m.status_id,
               m.status_updated_at, m.created_at, m.updated_at,
               mt.name as type, mt_parent.name as parent_type, mt_parent.id as parent_type_id,
               mts.status_value as status,
               p.handle as project_handle, p.display_name as project_name,
               t.cnt::text AS total_count,
               (SELECT mm_p.value FROM memory_metadata mm_p JOIN metadata md_p ON mm_p.metadata_id = md_p.id WHERE mm_p.memory_id = m.id AND md_p.field = 'is-pinned') AS is_pinned_raw,
          EXISTS(SELECT 1 FROM memory_metadata mm_s JOIN metadata md_s ON mm_s.metadata_id = md_s.id WHERE mm_s.memory_id = m.id AND md_s.field = 'seed-path') AS is_seeded_raw,
          ${SYNC_FLAGS_SELECT}
        FROM memories m
        INNER JOIN memory_types mt ON m.memory_type_id = mt.id
        LEFT JOIN memory_types mt_parent ON mt.parent_id = mt_parent.id
        INNER JOIN projects p ON m.project_id = p.id
        LEFT JOIN memory_type_statuses mts ON m.status_id = mts.id
        CROSS JOIN total t
        ${whereClause}
        ${sortKey === 'updated_at'
          ? `ORDER BY m.updated_at ${orderKey.toUpperCase()}, m.id ASC`
          : sortKey === 'created_at'
            ? `ORDER BY m.created_at ${orderKey.toUpperCase()}, m.id ASC`
            : sortKey === 'title'
              ? `ORDER BY m.title ${orderKey.toUpperCase()}, m.id ASC`
              : sortKey === 'slide_order'
                ? `ORDER BY ${slideOrderExpr} ${orderKey.toUpperCase()} NULLS LAST, m.created_at ASC, m.id ASC`
              : `ORDER BY m.updated_at DESC, m.id ASC`}
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}
      `;
      params.push(limitNum, offsetNum);
    }

    type LexicalRow = Memory & { total_count: string; project_handle: string; project_name: string; type: string; parent_type?: string; parent_type_id?: string; status: string; search_rank?: number; is_pinned_raw?: string; is_seeded_raw?: boolean; synced_claude_raw?: boolean; synced_codex_raw?: boolean; content_length_raw?: number; identifier_tier?: number };

    let results: LexicalRow[] = [];
    let totalCount = 0;

    /**
     * Execute the lexical pass: strict query, zero-result recount, and fallback.
     *
     * Deferred into a function so hybrid/semantic retrieval controls WHEN it
     * runs. Executing it inline made two claims false at once: hybrid latency
     * was lexical + semantic instead of max(lexical, semantic), and mode=semantic
     * ran a full keyword search the service reported it had not run.
     */
    const runLexicalPass = async (): Promise<void> => {
      if (lexicalPageParamIndex >= 0) {
        params[lexicalPageParamIndex] = lexicalLimit;
        params[lexicalPageParamIndex + 1] = lexicalOffset;
      }
      results = await query<LexicalRow>(sql, params);
    if (results.length > 0) {
      totalCount = parseInt(results[0].total_count, 10);
    } else if (q && q.trim()) {
      // Count for search query when no results.
      //
      // This recount decides whether the zero-result fallback runs, so it MUST
      // apply the same eligibility as the strict pass. It previously rebuilt its
      // own condition list and omitted pinned, sync flags, min_length, tag,
      // handle, and name — so a strict match that the filters excluded still
      // made the count non-zero, which both reported a count with no rows and
      // suppressed a fallback that would have found an eligible memory.
      //
      // Reusing the snapshot captured for the fallback removes the second
      // reconstruction entirely: by construction it carries every strict filter.
      const searchText = normalizeWebsearchQuery(q);
      const countParams: any[] = fallbackFilterParams.slice();
      let countWhereBase = fallbackFilterClause ?? '';
      // tag / handle / name live outside the strict CTE, so fold them in here
      // the same way the fallback plan does.
      const countOuter = outerFilterConditions(
        { tag, handle: filterHandle, name: filterName, externalUrl: externalUrlFilter },
        countParams.length + 1,
      );
      if (countOuter.conditions.length > 0) {
        countWhereBase = `${countWhereBase}${countOuter.conditions.join(' AND ')} AND `;
        countParams.push(...countOuter.params);
      }
      const countParamIndex = countParams.length + 1;
      countParams.push(searchText);
      const countWhereClause = countWhereBase;

      // Count sources come from the same shared builder as the result query, so
      // total_count can never drift from the rows actually returned.
      const countUnions = countSourceUnions({
        whereClause: countWhereClause,
        searchQuery: `websearch_to_tsquery('english', $${countParamIndex})`,
        tagPattern: `$${countParamIndex}`,
        mode,
      });
      // The count must see identifier matches too, or a handle-only hit is
      // returned by the result query and missing from total_count.
      if (mode === 'all' || mode === 'content') {
        countParams.push(normalizeIdentifier(q));
        const countNormalizedParam = `$${countParams.length}`;
        let countUuidParam: string | null = null;
        if (isUuidLike(q)) {
          countParams.push(String(q).trim());
          countUuidParam = `$${countParams.length}`;
        }
        countUnions.push(identifierCountUnion({
          whereClause: countWhereClause,
          normalizedParam: countNormalizedParam,
          uuidParam: countUuidParam,
        }));
      }

      const countSql = `
        SELECT COUNT(DISTINCT memory_id) as cnt FROM (
          ${countUnions.join(' UNION ')}
        ) matches
      `;

      const countResult = await query<{ cnt: string }>(countSql, countParams);
      totalCount = countResult.length > 0 ? parseInt(countResult[0].cnt, 10) : 0;
    }
    if (q && q.trim()) {
      // If no strict results, or exactly one natural-language strict result,
      // expand with prefix matches. In the sparse case the strict branches are
      // INCLUDED in the same SQL universe; replacing them would lose the hit.
      // tags-only mode has no fallback: the fallback matches title/content/chunk
      // text, and in tags mode those branches are excluded, leaving a query with
      // no branches at all. Postgres then rejects the unreferenced parameter
      // with "could not determine data type of parameter".
      let expandSparse = sortKey === 'relevance' && shouldExpandSparseStrictQuery(String(q), totalCount);
      if (expandSparse && fallbackFilterClause !== null) {
        const exactParams = fallbackFilterParams.slice();
        let exactClause = fallbackFilterClause;
        const outer = outerFilterConditions(
          { tag, handle: filterHandle, name: filterName, externalUrl: externalUrlFilter }, exactParams.length + 1,
        );
        if (outer.conditions.length > 0) {
          exactClause += `${outer.conditions.join(' AND ')} AND `;
          exactParams.push(...outer.params);
        }
        // Exact handles/UUIDs are lookups, not free-text searches. Their
        // existing count and pagination contract must not expand.
        expandSparse = !(await shouldShortCircuitForIdentifier({
          q: String(q), filterClause: exactClause, filterParams: exactParams,
        }));
      }
      if ((totalCount === 0 || expandSparse) && mode !== 'tags' && fallbackFilterClause !== null) {
        const plan = buildFallbackPlan({
          q: String(q),
          mode,
          filterClause: fallbackFilterClause,
          filterParams: fallbackFilterParams,
          outerFilters: { tag, handle: filterHandle, name: filterName, externalUrl: externalUrlFilter },
          includeStrict: expandSparse,
        });
        if (plan.tokens.length > 0) {
          const fbParams: any[] = plan.params.slice();
          const fbCtes = plan.ctes;
          const titleBonusFbExpr = plan.titleBonusExpr;
          let strictTierExpr = '0';
          if (expandSparse) {
            let strictId = results[0]?.id;
            if (!strictId && lexicalPageParamIndex >= 0) {
              const firstPageParams = params.slice();
              firstPageParams[lexicalPageParamIndex] = 1;
              firstPageParams[lexicalPageParamIndex + 1] = 0;
              const firstStrict = await query<LexicalRow>(sql, firstPageParams);
              strictId = firstStrict[0]?.id;
            }
            fbParams.push(strictId ?? null);
            strictTierExpr = `CASE WHEN m.id = $${fbParams.length}::uuid THEN 1 ELSE 0 END`;
          }

          let fbSql = `
            WITH matching_memories AS (
              ${fbCtes.join(' UNION ')}
            )
            SELECT
              m.id, m.project_id, m.handle, m.title, m.content, m.memory_type_id, m.status_id,
              m.status_updated_at, m.created_at, m.updated_at,
              mt.name as type,
              mt_parent.name as parent_type,
              mt_parent.id as parent_type_id,
              mts.status_value as status,
              p.handle as project_handle,
              p.display_name as project_name,
              ((MAX(mm.rank) ${titleBonusFbExpr} ${plan.identifierBonusExpr ?? ''}) * ${authorityModifierExpr()}) AS search_rank,
              ${strictTierExpr} AS strict_match_tier,
              ${plan.identifierTierExpr ?? '0'} AS identifier_tier,
              COUNT(*) OVER() AS total_count,
              (SELECT mm_p.value FROM memory_metadata mm_p JOIN metadata md_p ON mm_p.metadata_id = md_p.id WHERE mm_p.memory_id = m.id AND md_p.field = 'is-pinned') AS is_pinned_raw,
              EXISTS(SELECT 1 FROM memory_metadata mm_s JOIN metadata md_s ON mm_s.metadata_id = md_s.id WHERE mm_s.memory_id = m.id AND md_s.field = 'seed-path') AS is_seeded_raw,
              ${SYNC_FLAGS_SELECT}
            FROM memories m
            INNER JOIN matching_memories mm ON m.id = mm.id
            INNER JOIN memory_types mt ON m.memory_type_id = mt.id
            LEFT JOIN memory_types mt_parent ON mt.parent_id = mt_parent.id
            INNER JOIN projects p ON m.project_id = p.id
            LEFT JOIN memory_type_statuses mts ON m.status_id = mts.id
          `;
          // tag / handle / name are folded into the plan's filter clause, so
          // they are not reapplied here — one place to forget them, not two.
          fbSql += `
            GROUP BY m.id, m.project_id, m.handle, m.title, m.content, m.memory_type_id, m.status_id,
                     m.status_updated_at, m.created_at, m.updated_at, mt.name, mt_parent.name, mt_parent.id, mts.status_value,
                     p.handle, p.display_name
            ORDER BY strict_match_tier DESC, identifier_tier DESC, search_rank DESC, m.updated_at DESC, m.id ASC
            LIMIT $${fbParams.length + 1} OFFSET $${fbParams.length + 2}
          `;
          // When fusing, the fallback is a lexical CANDIDATE source, not a page:
          // it must return the full window at offset 0 so fusion can order and
          // page the union. Fetching offset+limit here applied the offset twice
          // and made a truncated page look exhausted.
          fbParams.push(lexicalLimit, lexicalOffset);
          results = await query<Memory & { total_count: string; project_handle: string; project_name: string; type: string; status: string; search_rank?: number }>(fbSql, fbParams);
          if (results.length === 0 && lexicalOffset > 0) {
            // COUNT(*) OVER() has no row to attach to beyond the last page.
            // Reuse the identical eligibility/ranking SQL at offset zero.
            fbParams[fbParams.length - 2] = 1;
            fbParams[fbParams.length - 1] = 0;
            const first = await query<LexicalRow>(fbSql, fbParams);
            totalCount = first.length > 0 ? parseInt(first[0].total_count, 10) : 0;
          } else {
            totalCount = results.length > 0 ? parseInt(results[0].total_count, 10) : 0;
          }
        }
      }
    }
    if (results.length === 0 && !(q && q.trim())) {
      // Count for regular query when no results
      const countConditions: string[] = [];
      const countParams: any[] = [];

      if (tag) {
        countConditions.push(`EXISTS (
          SELECT 1 FROM memory_tags mt
          INNER JOIN tags t ON mt.tag_id = t.id
          WHERE mt.memory_id = m.id AND t.name = $${countParams.length + 1}
        )`);
        countParams.push(tag);
      }

      if (resolvedProjectIds && resolvedProjectIds.length > 0) {
        countConditions.push(`m.project_id = ANY($${countParams.length + 1})`);
        countParams.push(resolvedProjectIds);
      }

      if (idPrefix) {
        countConditions.push(`m.id::text LIKE $${countParams.length + 1}`);
        countParams.push(idPrefix + '%');
      }
      if (externalUrlFilter) {
        countConditions.push(externalUrlFilterCondition(countParams.length + 1));
        countParams.push(externalUrlFilter);
      }

      let countMemoryTypeId: string | undefined;
      if (type) {
        const typeResult = await query<{ id: string }>(
          'SELECT id FROM memory_types WHERE name = $1',
          [type]
        );
        if (typeResult.length > 0) {
          countMemoryTypeId = typeResult[0].id;
          countConditions.push(`m.memory_type_id = $${countParams.length + 1}`);
          countParams.push(countMemoryTypeId);
        }
      }

      if (status && countMemoryTypeId) {
        const statusResult = await query<{ id: string }>(
          'SELECT id FROM memory_type_statuses WHERE status_value = $1 AND memory_type_id = $2',
          [status, countMemoryTypeId]
        );
        if (statusResult.length > 0) {
          countConditions.push(`m.status_id = $${countParams.length + 1}`);
          countParams.push(statusResult[0].id);
        }
      }

      // Date filtering for count (convert UTC to user's timezone for comparison)
      if (created_after) {
        countConditions.push(`(m.created_at AT TIME ZONE $${countParams.length + 1})::date >= $${countParams.length + 2}::date`);
        countParams.push(timezone, created_after);
      }
      if (created_before) {
        countConditions.push(`(m.created_at AT TIME ZONE $${countParams.length + 1})::date <= $${countParams.length + 2}::date`);
        countParams.push(timezone, created_before);
      }

      const countWhereClause = countConditions.length > 0 ? `WHERE ${countConditions.join(' AND ')}` : '';
      const countSql = `SELECT COUNT(*) as cnt FROM memories m ${countWhereClause}`;

      const countResult = await query<{ cnt: string }>(countSql, countParams);
      totalCount = countResult.length > 0 ? parseInt(countResult[0].cnt, 10) : 0;
      }
    };

    // The complete eligibility predicate for semantic work. `fallbackFilterClause`
    // is captured before tag/handle/name, which the lexical SQL applies outside
    // the ranking CTE — so the raw snapshot would let semantic candidates and
    // the identifier preflight bypass those three.
    let semanticClause = fallbackFilterClause ?? '';
    const semanticParams = (fallbackFilterParams ?? []).slice();
    if (wantsSemantic && fallbackFilterClause !== null) {
      const semanticOuter = outerFilterConditions(
        { tag, handle: filterHandle, name: filterName, externalUrl: externalUrlFilter },
        semanticParams.length + 1,
      );
      if (semanticOuter.conditions.length > 0) {
        semanticClause = `${semanticClause}${semanticOuter.conditions.join(' AND ')} AND `;
        semanticParams.push(...semanticOuter.params);
      }
    }

    // An exact identifier means the caller wants THIS memory: serve the whole
    // request from the keyword path so its rank 1, filters, exact count, and
    // pagination are preserved untouched. Routing it through fusion instead
    // capped total_count at the candidate window and dropped pages beyond it.
    let exactShortCircuit = false;
    if (wantsSemantic && fallbackFilterClause !== null) {
      exactShortCircuit = await shouldShortCircuitForIdentifier({
        q: q!,
        filterClause: semanticClause,
        filterParams: semanticParams,
      });
    }

    // Keyword mode — and an exact-identifier request, which is keyword mode in
    // all but name — runs the lexical pass directly. Other fused modes hand it
    // to the service, which starts it concurrently with the semantic leg and
    // skips it entirely for ordinary semantic requests.
    const fuseThisRequest = wantsSemantic && !exactShortCircuit;
    if (exactShortCircuit) {
      // Serve the keyword page, not the candidate window: this request keeps
      // the keyword count and pagination contract exactly.
      lexicalLimit = limitNum;
      lexicalOffset = offsetNum;
    }
    if (!fuseThisRequest) {
      await runLexicalPass();
    }

    // Hybrid / semantic fusion.
    //
    // The lexical pass is deferred into runLexicalPass() so the service starts
    // it concurrently with the semantic leg — and skips it entirely for
    // ordinary semantic requests. Running it inline made hybrid latency
    // additive and made mode=semantic silently perform a full keyword search.
    let searchMeta: SearchMeta | undefined;
    let fusedCountIsExact = false;
    let fusedHasMore = false;
    /** Fused score per returned memory, so the response reports the value that
     *  actually ordered it rather than a fabricated lexical rank. */
    let fusedScoreById: Map<string, number> | undefined;

    if (exactShortCircuit) {
      // Keyword results, keyword counts, keyword pagination — reported as what
      // it is so callers can see why no semantic work happened.
      searchMeta = exactIdentifierSearchMeta(retrievalMode);
    } else if (fuseThisRequest) {
      let fusion;
      try {
        fusion = await hybridMemorySearch({
          requestedMode: retrievalMode,
          q: q!,
          limit: limitNum,
          offset: offsetNum,
          filterClause: semanticClause,
          filterParams: semanticParams,
          runLexical: async ({ limit: wantDepth }) => {
            await runLexicalPass();
            const ranked = results.map((r) => r.id);
            return {
              rankedIds: ranked.slice(0, wantDepth),
              // The window COUNT is the true corpus size for this query, so
              // exhaustion is known exactly rather than inferred from whether
              // the page happened to come up short — which reported inexact
              // whenever exactly `wantDepth` rows existed.
              exhausted: totalCount > 0 ? totalCount <= wantDepth : ranked.length < wantDepth,
            };
          },
          semanticSource: await getMemoriesCollection(),
        });
      } catch (err) {
        if (err instanceof SemanticModeUnavailableError) {
          // Explicit mode=semantic has no keyword leg to fall back to, so this
          // is a service failure rather than an empty result.
          return reply.code(503).send({
            error: 'Semantic retrieval is unavailable',
            search_meta: {
              requested_mode: retrievalMode,
              executed_mode: retrievalMode,
              degraded: true,
              reason: err.reason,
            },
          });
        }
        throw err;
      }

      const byId = new Map(results.map((r) => [r.id, r]));

      // Memories the semantic leg found that the lexical pass never loaded.
      const missingIds = fusion.memoryIds.filter((id) => !byId.has(id));
      if (missingIds.length > 0) {
        const extra = await query<any>(
          `SELECT
             m.id, m.project_id, m.handle, m.title, m.content, m.memory_type_id, m.status_id,
             m.status_updated_at, m.created_at, m.updated_at,
             mt.name as type, mt_parent.name as parent_type, mt_parent.id as parent_type_id,
             mts.status_value as status,
             p.handle as project_handle, p.display_name as project_name,
             0 AS identifier_tier,
             (SELECT mm_p.value FROM memory_metadata mm_p JOIN metadata md_p ON mm_p.metadata_id = md_p.id WHERE mm_p.memory_id = m.id AND md_p.field = 'is-pinned') AS is_pinned_raw,
             EXISTS(SELECT 1 FROM memory_metadata mm_s JOIN metadata md_s ON mm_s.metadata_id = md_s.id WHERE mm_s.memory_id = m.id AND md_s.field = 'seed-path') AS is_seeded_raw,
             ${SYNC_FLAGS_SELECT}
           FROM memories m
           INNER JOIN memory_types mt ON m.memory_type_id = mt.id
           LEFT JOIN memory_types mt_parent ON mt.parent_id = mt_parent.id
           INNER JOIN projects p ON m.project_id = p.id
           LEFT JOIN memory_type_statuses mts ON m.status_id = mts.id
           WHERE m.id = ANY($1::uuid[])`,
          [missingIds],
        );
        // search_rank is deliberately absent on these rows: they were never
        // lexically ranked, and emitting 0 would present a fabricated lexical
        // score as the value that ordered them.
        for (const row of extra) byId.set(row.id, row);
      }

      results = fusion.memoryIds
        .map((id) => byId.get(id))
        .filter(Boolean) as typeof results;
      totalCount = fusion.totalCount;
      fusedCountIsExact = fusion.totalCountIsExact;
      fusedHasMore = fusion.hasMore;
      searchMeta = fusion.searchMeta;
      fusedScoreById = new Map(fusion.results.map((r) => [r.memoryId, r.score]));
    }

    const isCompact = compact === 'true';

    if (isCompact) {
      // Fetch tags for all memories in one query
      const memoryIds = results.map(r => r.id);
      const tagsMap = new Map<string, TagRef[]>();

      if (memoryIds.length > 0) {
        const tagResults = await query<{ memory_id: string; tag_id: string; name: string }>(
          `SELECT mt.memory_id, t.id as tag_id, t.name
           FROM memory_tags mt
           INNER JOIN tags t ON mt.tag_id = t.id
           WHERE mt.memory_id = ANY($1)`,
          [memoryIds]
        );

        for (const { memory_id, tag_id, name } of tagResults) {
          if (!tagsMap.has(memory_id)) {
            tagsMap.set(memory_id, []);
          }
          tagsMap.get(memory_id)!.push({ id: tag_id, name });
        }
      }

      const compactMemories: CompactMemory[] = results.map(({ total_count, project_handle, project_name, search_rank, is_pinned_raw, is_seeded_raw, synced_claude_raw, synced_codex_raw, content_length_raw, ...memory }) => ({
        id: memory.id,
        project_id: memory.project_id,
        project_handle,
        project_name,
        handle: memory.handle,
        title: memory.title,
        type: memory.type as CompactMemory['type'],
        memory_type_id: memory.memory_type_id,
        ...(memory.parent_type ? { parent_type: memory.parent_type } : {}),
        ...(memory.parent_type_id ? { parent_type_id: memory.parent_type_id } : {}),
        status: memory.status,
        tags: tagsMap.get(memory.id) || [],
        is_pinned: is_pinned_raw === 'true',
        is_seeded: is_seeded_raw === true,
        synced_claude: synced_claude_raw === true,
        synced_codex: synced_codex_raw === true,
        content_length: content_length_raw ?? 0,
        created_at: memory.created_at,
        updated_at: memory.updated_at,
        content_excerpt: generateExcerpt(memory.content),
        // In fused modes the ordering value is the RRF score, not the lexical
        // rank — a semantic-only row has no lexical rank at all. Reporting
        // search_rank there would present a fabricated 0 as the score that
        // ordered the row.
        ...(fusedScoreById
          ? { score: fusedScoreById.get(memory.id) ?? 0 }
          : isSearching && search_rank !== undefined ? { score: search_rank } : {})
      }));

      return {
        memories: compactMemories,
        ...(searchMeta ? { search_meta: searchMeta } : {}),
        pagination: {
          total_count: totalCount,
          // Keyword mode keeps its exact count. Fused modes count the
          // deduplicated union inside the candidate window, which equals the
          // corpus only when both sources were exhausted.
          ...(fusedScoreById ? { total_count_is_exact: fusedCountIsExact } : {}),
          limit: limitNum,
          offset: offsetNum,
          has_more: fusedScoreById ? fusedHasMore : offsetNum + limitNum < totalCount
        }
      };
    }

    const nonCompactMemoryIds = results.map(r => r.id);
    const metadataMap = new Map<string, Record<string, string>>();
    if (nonCompactMemoryIds.length > 0) {
      const metaRows = await query<{ memory_id: string; field: string; value: string }>(
        `SELECT mm.memory_id, md.field, mm.value
         FROM memory_metadata mm
         INNER JOIN metadata md ON mm.metadata_id = md.id
         WHERE mm.memory_id = ANY($1)`,
        [nonCompactMemoryIds]
      );
      for (const { memory_id, field, value } of metaRows) {
        if (!metadataMap.has(memory_id)) metadataMap.set(memory_id, {});
        metadataMap.get(memory_id)![field] = value;
      }
    }

    const memories = results.map(({ total_count, project_handle, project_name, parent_type, parent_type_id, is_pinned_raw, is_seeded_raw, synced_claude_raw, synced_codex_raw, content_length_raw, identifier_tier, search_rank, ...memory }) => {
      const meta = metadataMap.get(memory.id);
      return {
        ...memory,
        ...(parent_type ? { parent_type } : {}),
        ...(parent_type_id ? { parent_type_id } : {}),
        is_pinned: is_pinned_raw === 'true',
        is_seeded: is_seeded_raw === true,
        synced_claude: synced_claude_raw === true,
        synced_codex: synced_codex_raw === true,
        content_length: content_length_raw ?? 0,
        project: {
          id: memory.project_id,
          handle: project_handle,
          name: project_name
        },
        // Same rule as the compact path: in fused modes the ordering value is
        // the RRF score. Leaking search_rank here reported 0 for semantic-only
        // rows that RRF had in fact ranked.
        ...(fusedScoreById
          ? { search_rank: fusedScoreById.get(memory.id) ?? 0 }
          : search_rank !== undefined ? { search_rank } : {}),
        ...(meta && Object.keys(meta).length > 0 ? { metadata: meta } : {}),
      };
    });

    return {
      memories,
      ...(searchMeta ? { search_meta: searchMeta } : {}),
      pagination: {
        total_count: totalCount,
        // Keyed on fusion, not on search_meta: an exact-identifier request
        // carries search_meta but keeps the keyword count contract.
        ...(fusedScoreById ? { total_count_is_exact: fusedCountIsExact } : {}),
        limit: limitNum,
        offset: offsetNum,
        has_more: fusedScoreById ? fusedHasMore : offsetNum + limitNum < totalCount
      }
    };
  });

  // GET /api/memories/:memoryId/metadata - list all metadata for a memory
  fastify.get('/:memoryId/metadata', async (request, reply) => {
    const { memoryId } = request.params as { memoryId: string };
    if (!isUuid(memoryId)) {
      return reply.code(400).send({ error: 'memoryId must be a UUID' });
    }

    // Verify memory exists
    const [memory] = await query<{ id: string }>('SELECT id FROM memories WHERE id = $1', [memoryId]);
    if (!memory) {
      return reply.code(404).send({ error: 'Memory not found' });
    }

    const rows = await query<{ field: string; value: string; value_type: string; description: string }>(
      `SELECT md.field, mm.value, md.value_type, md.description
       FROM memory_metadata mm
       JOIN metadata md ON mm.metadata_id = md.id
       WHERE mm.memory_id = $1
       ORDER BY md.field`,
      [memoryId]
    );

    return { metadata: rows };
  });

  // PUT /api/memories/:memoryId/metadata/:field - set a metadata value
  fastify.put('/:memoryId/metadata/:field', async (request, reply) => {
    const { memoryId, field } = request.params as { memoryId: string; field: string };
    const { value } = request.body as { value: string };

    if (!isUuid(memoryId)) {
      return reply.code(400).send({ error: 'memoryId must be a UUID' });
    }

    if (value === undefined || value === null) {
      return reply.code(400).send({ error: 'value is required' });
    }

    // Verify memory exists
    const [memory] = await query<{ id: string }>('SELECT id FROM memories WHERE id = $1', [memoryId]);
    if (!memory) {
      return reply.code(404).send({ error: 'Memory not found' });
    }

    // Get or verify metadata field definition
    const [metadataDef] = await query<{ id: string; value_type: string }>(
      `SELECT id, value_type FROM metadata WHERE entity_type = 'memory' AND field = $1`,
      [field]
    );

    if (!metadataDef) {
      return reply.code(404).send({ error: `Metadata field '${field}' not defined for memories` });
    }

    // Upsert the value
    await query(
      `INSERT INTO memory_metadata (memory_id, metadata_id, value)
       VALUES ($1, $2, $3)
       ON CONFLICT (memory_id, metadata_id)
       DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [memoryId, metadataDef.id, String(value)]
    );

    return {
      field,
      value: String(value),
      value_type: metadataDef.value_type
    };
  });

  // DELETE /api/memories/:memoryId/metadata/:field - remove a metadata value
  fastify.delete('/:memoryId/metadata/:field', async (request, reply) => {
    const { memoryId, field } = request.params as { memoryId: string; field: string };

    if (!isUuid(memoryId)) {
      return reply.code(400).send({ error: 'memoryId must be a UUID' });
    }

    // Verify memory exists
    const [memory] = await query<{ id: string }>('SELECT id FROM memories WHERE id = $1', [memoryId]);
    if (!memory) {
      return reply.code(404).send({ error: 'Memory not found' });
    }

    // Get metadata field definition
    const [metadataDef] = await query<{ id: string }>(
      `SELECT id FROM metadata WHERE entity_type = 'memory' AND field = $1`,
      [field]
    );

    if (!metadataDef) {
      return reply.code(404).send({ error: `Metadata field '${field}' not defined for memories` });
    }

    const result = await query(
      `DELETE FROM memory_metadata WHERE memory_id = $1 AND metadata_id = $2`,
      [memoryId, metadataDef.id]
    );

    return reply.code(204).send();
  });

  // POST /api/memories/:memoryId/sync-external - Re-fetch from external source and update
  fastify.post('/:memoryId/sync-external', async (request, reply) => {
    const { memoryId } = request.params as { memoryId: string };
    const { mode } = request.query as { mode?: 'update' | 'snapshot' };
    const { includeComments = true } = request.body as { includeComments?: boolean } || {};
    const syncMode = mode || 'update';

    if (!isUuid(memoryId)) {
      return reply.code(400).send({ error: 'memoryId must be a UUID' });
    }

    // Get memory with external source metadata and project handle
    const memoryResult = await query<{
      id: string;
      project_id: string;
      project_handle: string;
      handle: string;
      title: string;
      content: string;
    }>(
      `SELECT m.id, m.project_id, p.handle as project_handle, m.handle, m.title, m.content
       FROM memories m
       INNER JOIN projects p ON m.project_id = p.id
       WHERE m.id = $1`,
      [memoryId]
    );

    if (memoryResult.length === 0) {
      return reply.code(404).send({ error: 'Memory not found' });
    }

    const memory = memoryResult[0];

    // Get external source metadata
    const metadataResult = await query<{ field: string; value: string }>(
      `SELECT m.field, mm.value
       FROM memory_metadata mm
       INNER JOIN metadata m ON mm.metadata_id = m.id
       WHERE mm.memory_id = $1 AND m.field LIKE 'external-source-%'`,
      [memoryId]
    );

    const metadata: Record<string, string> = {};
    for (const row of metadataResult) {
      metadata[row.field] = row.value;
    }

    const sourceType = metadata['external-source-type'];
    const sourceUrl = metadata['external-source-url'];
    let sourceId: string | undefined = metadata['external-source-id'];

    // Backfill support: older/manual/MCP-created records may have type+url but no extracted id yet.
    if (!sourceId && sourceType === 'google-doc' && sourceUrl) {
      sourceId = parseGoogleDocId(sourceUrl) || undefined;
    }

    if (!sourceType || !sourceId) {
      return reply.code(400).send({
        error: 'Memory has no external source to sync from',
      });
    }

    // Currently only Google Docs is supported
    if (sourceType !== 'google-doc') {
      return reply.code(400).send({
        error: `External source type '${sourceType}' is not supported for sync`,
      });
    }

    // Check Google availability
    const status = await checkGoogleStatus();
    if (!status.available) {
      return reply.code(503).send({
        error: 'Google integration unavailable',
        reason: status.reason,
      });
    }

    try {
      // Fetch fresh content
      const doc = await fetchGoogleDoc(sourceId);

      // Fetch comments if requested (will sync as anchored comments, not appended markdown)
      let googleComments: GoogleComment[] = [];
      if (includeComments) {
        googleComments = await fetchDocComments(sourceId);
      }

      const client = await getClient();
      const contentHash = computeContentHash(doc.content);
      try {
        await client.query('BEGIN');

        let newSnapshotNum = await getCurrentSnapshot(memoryId, client);

        if (syncMode === 'snapshot') {
          const nextNum = newSnapshotNum;

          // Fetch current comments for snapshot
          const commentsResult = await client.query<{
            id: string;
            content: string;
            anchor_text: string | null;
            anchor_prefix: string | null;
            anchor_suffix: string | null;
            status: string;
            author: string;
            parent_comment_id: string | null;
            created_at: string;
          }>(
            `SELECT id, content, anchor_text, anchor_prefix, anchor_suffix, status, author, parent_comment_id, created_at
             FROM comments WHERE entity_type = 'memory' AND entity_id = $1 ORDER BY created_at`,
            [memoryId]
          );
          const commentsSnapshotData = commentsResult.rows.length > 0 ? JSON.stringify(commentsResult.rows) : null;

          // Save current content as pre-sync snapshot (new content becomes live, no need to snapshot it separately)
          const currentHash = computeContentHash(memory.content);
          newSnapshotNum = nextNum;
          await client.query(
            `INSERT INTO memory_snapshots (memory_id, snapshot_number, content, content_hash, source, comments_snapshot)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [memoryId, newSnapshotNum, memory.content, currentHash, 'pre-sync', commentsSnapshotData]
          );

          // Update memory content (current_snapshot is computed from snapshot records)
          await client.query(
            'UPDATE memories SET content = $1, updated_at = NOW() WHERE id = $2',
            [doc.content, memoryId]
          );
        } else {
          // Update mode: just overwrite content, no versioning
          await client.query(
            'UPDATE memories SET content = $1, updated_at = NOW() WHERE id = $2',
            [doc.content, memoryId]
          );
        }

        // Update chunks if content is chunked
        await client.query('DELETE FROM memory_chunks WHERE memory_id = $1', [memoryId]);

        const CHUNK_SIZE = 2000;
        if (doc.content.length > CHUNK_SIZE) {
          let start = 0;
          let chunkIndex = 0;
          while (start < doc.content.length) {
            const chunk = doc.content.slice(start, start + CHUNK_SIZE);
            await client.query(
              'INSERT INTO memory_chunks (memory_id, chunk_index, content) VALUES ($1, $2, $3)',
              [memoryId, chunkIndex, chunk]
            );
            start += CHUNK_SIZE;
            chunkIndex++;
          }
        }

        // Update last synced timestamp
        const syncedAt = new Date().toISOString();
        if (!metadata['external-source-id']) {
          const sourceIdMetaResult = await client.query<{ id: string }>(
            "SELECT id FROM metadata WHERE entity_type = 'memory' AND field = 'external-source-id'"
          );
          if (sourceIdMetaResult.rows.length > 0) {
            await client.query(
              `INSERT INTO memory_metadata (memory_id, metadata_id, value)
               VALUES ($1, $2, $3)
               ON CONFLICT (memory_id, metadata_id) DO UPDATE SET value = $3, updated_at = NOW()`,
              [memoryId, sourceIdMetaResult.rows[0].id, sourceId]
            );
          }
        }
        const metaResult = await client.query<{ id: string }>(
          "SELECT id FROM metadata WHERE entity_type = 'memory' AND field = 'external-source-last-synced-at'"
        );
        if (metaResult.rows.length > 0) {
          await client.query(
            `INSERT INTO memory_metadata (memory_id, metadata_id, value)
             VALUES ($1, $2, $3)
             ON CONFLICT (memory_id, metadata_id) DO UPDATE SET value = $3, updated_at = NOW()`,
            [memoryId, metaResult.rows[0].id, syncedAt]
          );
        }

        // Sync comments if requested: only delete Google-imported comments, preserve local ones
        let commentsSynced = 0;
        if (includeComments && googleComments.length > 0) {
          // Delete only Google-imported comments (author contains date pattern like "Name (Jan 1, 2026)")
          // Local comments have author = 'user', 'claude-code', etc.
          await client.query(
            `DELETE FROM comments
             WHERE entity_type = 'memory' AND entity_id = $1
             AND author ~ '\\([A-Z][a-z]{2} [0-9]{1,2}, [0-9]{4}\\)$'`,
            [memoryId]
          );

          // Create anchored comments from Google Doc comments
          for (const gComment of googleComments) {
            // Find anchor context if the comment has quoted text
            let anchorText: string | null = null;
            let anchorPrefix: string | null = null;
            let anchorSuffix: string | null = null;

            if (gComment.quotedText) {
              const context = findAnchorContext(doc.content, gComment.quotedText);
              if (context.found) {
                // Cap the quoted passage to the anchor_text column width so the
                // INSERT never trips Postgres 22001 (value too long for
                // character varying(500)).
                anchorText = capAnchorText(gComment.quotedText);
                anchorPrefix = context.anchorPrefix;
                anchorSuffix = context.anchorSuffix;
              }
            }

            // Format author with date (truncate to 50 chars for DB constraint)
            const formatAuthor = (name: string, date?: string) => {
              const formatted = date
                ? `${name} (${new Date(date).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })})`
                : name;
              return formatted.slice(0, 50);
            };

            const authorWithDate = formatAuthor(gComment.author, gComment.createdTime);

            // Create the parent comment
            const parentResult = await client.query(
              `INSERT INTO comments (entity_type, entity_id, content, anchor_text, anchor_prefix, anchor_suffix, author, status)
               VALUES ('memory', $1, $2, $3, $4, $5, $6, $7)
               RETURNING id`,
              [
                memoryId,
                gComment.content,
                anchorText,
                anchorPrefix,
                anchorSuffix,
                authorWithDate,
                gComment.resolved ? 'resolved' : 'active',
              ]
            );
            commentsSynced++;

            // Create threaded replies as child comments
            const parentCommentId = parentResult.rows[0].id;
            for (const reply of gComment.replies) {
              const replyAuthor = formatAuthor(reply.author, reply.createdTime);
              await client.query(
                `INSERT INTO comments (entity_type, entity_id, content, author, parent_comment_id)
                 VALUES ('memory', $1, $2, $3, $4)`,
                [memoryId, reply.content, replyAuthor, parentCommentId]
              );
              commentsSynced++;
            }
          }
        }

        await client.query('COMMIT');
        client.release();

        // After commit: localize base64 images from Google Doc export.
        // Delete old memory-associated files first, then extract new ones.
        let imagesLocalized = 0;
        try {
          await deleteMemoryFiles(memoryId);
          const localizedContent = await localizeDocImages(
            doc.content, memory.project_id, memoryId, memory.project_handle, sourceId
          );
          if (localizedContent !== doc.content) {
            await query(
              'UPDATE memories SET content = $1, updated_at = NOW() WHERE id = $2',
              [localizedContent, memoryId]
            );
            await query('DELETE FROM memory_chunks WHERE memory_id = $1', [memoryId]);
            const CHUNK_SIZE = 2000;
            if (localizedContent.length > CHUNK_SIZE) {
              let start = 0;
              let chunkIndex = 0;
              while (start < localizedContent.length) {
                const chunk = localizedContent.slice(start, start + CHUNK_SIZE);
                await query(
                  'INSERT INTO memory_chunks (memory_id, chunk_index, content) VALUES ($1, $2, $3)',
                  [memoryId, chunkIndex, chunk]
                );
                start += CHUNK_SIZE;
                chunkIndex++;
              }
            }
            imagesLocalized = 1; // flag that images were processed
          }
        } catch {
          // Image localization is best-effort; synced content remains
        }

        return {
          id: memoryId,
          synced: true,
          mode: syncMode,
          snapshot: newSnapshotNum,
          last_synced_at: syncedAt,
          comments_synced: commentsSynced,
          images_localized: imagesLocalized,
          source: {
            type: sourceType,
            id: sourceId,
            url: metadata['external-source-url'],
          },
        };
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        try { client.release(); } catch { /* already released after commit */ }
      }
    } catch (err: any) {
      if (err.message?.includes('Failed to fetch') || err.message?.includes('Failed to export')) {
        return reply.code(502).send({
          error: 'Failed to fetch from external source',
          message: err.message,
        });
      }
      throw err;
    }
  });
};

export default memoryRoutes;
