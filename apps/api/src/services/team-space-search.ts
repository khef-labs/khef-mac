import { query } from '../db/client';
import { getHiddenProjectHandles } from '../utils/hidden-projects';
import { urlComparisonKey } from '../utils/url-mentions';
import {
  teamCollectionPredicate,
  visibleCollectionPredicate,
  listCollectionHomes,
} from './collection-space';
import { lexicalMemoryIds } from './lexical-memory-search';
import {
  hybridMemorySearch,
  shouldShortCircuitForIdentifier,
  exactIdentifierSearchMeta,
  type ExecutedMode,
} from './hybrid-memory-search';
import { getMemoriesCollection } from './kvec-service';
import { searchUrlMentions } from './url-mention-search';

export async function searchTeamSpace(
  q: string,
  options: {
    teamId: string;
    project?: string;
    projectIds?: string[];
    limit: number;
    offset: number;
    mode: ExecutedMode;
    backends?: Set<string>;
  },
) {
  const team = (
    await query('SELECT id,name FROM session_teams WHERE id=$1', [
      options.teamId,
    ])
  )[0];
  if (!team)
    throw Object.assign(new Error('Team not found'), { statusCode: 404 });
  const backends = new Set(
    [...(options.backends ?? ['memories', 'collections'])].filter((value) =>
      ['memories', 'collections'].includes(value),
    ),
  );
  const hidden = await getHiddenProjectHandles();
  const params = [
    team.id,
    hidden,
    options.project ?? null,
    options.projectIds ?? null,
  ];
  const collectionScope = `${teamCollectionPredicate('c', '$1')} AND ${visibleCollectionPredicate('c', '$2')}
    AND ($3::text IS NULL OR EXISTS(SELECT 1 FROM projects scope_project WHERE scope_project.id=c.project_id
        AND (scope_project.id::text=$3 OR scope_project.handle=$3)))
      AND ($4::uuid[] IS NULL OR c.project_id=ANY($4))`;
  const filterClause = `NOT EXISTS(SELECT 1 FROM projects hidden_memory WHERE hidden_memory.id=m.project_id
    AND hidden_memory.handle=ANY($2::text[]))
    AND ($3::text IS NULL OR EXISTS(SELECT 1 FROM projects scope_memory WHERE scope_memory.id=m.project_id
      AND (scope_memory.id::text=$3 OR scope_memory.handle=$3)))
    AND ($4::uuid[] IS NULL OR m.project_id=ANY($4))
    AND EXISTS(SELECT 1 FROM collection_memories cm JOIN collections c ON c.id=cm.collection_id
      WHERE cm.memory_id=m.id AND ${collectionScope}) AND `;
  const contextPriority = `EXISTS(SELECT 1 FROM collection_memories own_cm JOIN collections own_c ON own_c.id=own_cm.collection_id
    WHERE own_cm.memory_id=m.id AND own_c.team_id=$1)`;
  const collectionResults = backends.has('collections')
    ? await listCollectionHomes({
        teamId: team.id,
        project: options.project,
        projectIds: options.projectIds,
        q,
        limit: options.limit,
        offset: options.offset,
      })
    : { collections: [], pagination: { total_count: 0 } };
  const response: any = {
    memories: [],
    collections: collectionResults.collections,
    sessions: [],
    source_code: [],
    commits: [],
    docs: [],
    meta: {
      query: q,
      team_id: team.id,
      backends: [...backends],
      errors: [],
      collection_pagination: collectionResults.pagination,
      ranking_tie_rule: 'six_decimal_relevance_then_team_ownership',
    },
  };
  if (!backends.has('memories')) return response;

  const loadPaths = async (page: string[]) => {
    const paths = await query(
      `SELECT cm.memory_id,c.id,c.name,c.team_id,c.project_id,
      p.display_name,p.name AS project_name,t.name AS team_name,
      CASE WHEN ${teamCollectionPredicate('parent', '$1')} AND ${visibleCollectionPredicate('parent', '$2')}
        THEN parent.name END AS parent_name
    FROM collection_memories cm JOIN collections c ON c.id=cm.collection_id
    LEFT JOIN projects p ON p.id=c.project_id LEFT JOIN session_teams t ON t.id=c.team_id
    LEFT JOIN collections parent ON parent.id=c.parent_id
    WHERE ${collectionScope} AND cm.memory_id=ANY($5::uuid[])
    ORDER BY cm.memory_id,(c.team_id=$1) DESC NULLS LAST,c.home_kind,c.home_id,c.name,c.id`,
      [...params, page],
    );
    const pathById = new Map<string, any>();
    for (const path of paths)
      if (!pathById.has(path.memory_id)) {
        const homeName =
          path.team_id === team.id
            ? null
            : path.display_name || path.project_name || path.team_name;
        pathById.set(path.memory_id, {
          path: [team.name, homeName, path.parent_name, path.name]
            .filter(Boolean)
            .join(' › '),
          collection: {
            id: path.id,
            name: path.name,
            url: path.team_id
              ? `/collections/${path.id}`
              : `/projects/${path.project_id}/collections/${path.id}`,
          },
        });
      }
    return pathById;
  };

  if (urlComparisonKey(q)) {
    const result: any = await searchUrlMentions(q, {
      teamId: team.id,
      project: options.project,
      projectIds: options.projectIds,
      backends: new Set(['memories']),
      limit: options.limit,
      offset: options.offset,
    });
    const paths = await loadPaths(result.memories.map((row: any) => row.id));
    response.memories = result.memories
      .filter((row: any) => paths.has(row.id))
      .map((row: any) => ({ ...row, ...paths.get(row.id) }));
    response.meta = {
      ...response.meta,
      ...result.meta,
      backends: [...backends],
      team_id: team.id,
      collection_pagination: collectionResults.pagination,
    };
    response.meta.memory_pagination = {
      total_count: result.meta.totals.memories,
      total_count_is_exact: !result.meta.indexing_pending,
      offset: options.offset,
      limit: options.limit,
      has_more: options.offset + options.limit < result.meta.totals.memories,
    };
    return response;
  }
  const priorities = await query(
    `SELECT m.id FROM memories m WHERE ${filterClause} ${contextPriority}`,
    params,
  );
  const contextPriorityById = new Map<string, number>(
    priorities.map((row) => [row.id, 1]),
  );
  const exact = await shouldShortCircuitForIdentifier({
    q,
    filterClause,
    filterParams: params,
  });
  const fusion = await hybridMemorySearch({
    q,
    requestedMode: exact ? 'keyword' : options.mode,
    limit: 1000,
    offset: 0,
    candidateDepth: 200,
    filterClause,
    filterParams: params,
    contextPriorityById,
    loadSemanticSource: getMemoriesCollection,
    runLexical: async ({ limit }) => {
      const rankedIds = await lexicalMemoryIds(
        q,
        filterClause,
        params,
        limit,
        undefined,
        contextPriority,
      );
      return { rankedIds, exhausted: rankedIds.length < limit };
    },
  });
  if (exact) fusion.searchMeta = exactIdentifierSearchMeta(options.mode);
  // Revalidate the complete bounded candidate universe before counts, paging
  // and breadcrumbs. A removed/hidden path cannot survive a slow semantic leg.
  const matched = await query(
    `SELECT m.id,m.handle,m.title,left(m.content,500) AS content_excerpt,
      m.project_id,m.created_at,m.updated_at,mp.handle AS project_handle,mp.display_name AS project_display_name,
      mt.name AS type,mts.status_value AS status
    FROM memories m JOIN projects mp ON mp.id=m.project_id JOIN memory_types mt ON mt.id=m.memory_type_id
    LEFT JOIN memory_type_statuses mts ON mts.id=m.status_id
    WHERE ${filterClause} m.id=ANY($5::uuid[])`,
    [...params, fusion.memoryIds],
  );
  const byId = new Map(matched.map((row) => [row.id, row]));
  const ordered = fusion.memoryIds.filter((id) => byId.has(id));
  const page = ordered.slice(options.offset, options.offset + options.limit);
  const pathById = await loadPaths(page);
  response.memories = page
    .filter((id) => pathById.has(id))
    .map((id) => ({
      ...byId.get(id),
      ...pathById.get(id),
      score: fusion.results.find((row) => row.memoryId === id)?.score ?? 0,
    }));
  response.meta.memory_search_meta = fusion.searchMeta;
  response.meta.memory_pagination = {
    total_count: ordered.length,
    total_count_is_exact: fusion.totalCountIsExact,
    limit: options.limit,
    offset: options.offset,
    has_more: options.offset + options.limit < ordered.length,
  };
  return response;
}
