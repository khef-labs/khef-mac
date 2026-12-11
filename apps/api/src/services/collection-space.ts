import { query } from '../db/client';
import { getHiddenProjectHandles } from '../utils/hidden-projects';

/** A direct root link includes its children. A direct child link includes only
 * that child, independently of any root link that may later be removed. */
export function teamCollectionPredicate(alias: string, teamParam: string) {
  return `(${alias}.team_id=${teamParam} OR EXISTS (
    SELECT 1 FROM team_collection_links space_link WHERE space_link.team_id=${teamParam}
      AND (space_link.collection_id=${alias}.id OR space_link.collection_id=${alias}.parent_id)))`;
}

export function visibleCollectionPredicate(alias: string, hiddenParam: string) {
  return `NOT EXISTS(SELECT 1 FROM projects hidden_home WHERE hidden_home.id=${alias}.project_id
    AND hidden_home.handle=ANY(${hiddenParam}::text[]))`;
}

export function collectionSummary(row: any) {
  const home = row.team_id
    ? {
        kind: 'team',
        id: row.team_id,
        name: row.team_name,
        url: `/teams/${row.team_id}?view=space`,
      }
    : {
        kind: 'project',
        id: row.project_id,
        handle: row.project_handle,
        name: row.project_display_name || row.project_name,
        url: `/projects/${row.project_id}/collections`,
      };
  return {
    ...row,
    home,
    url: row.team_id
      ? `/collections/${row.id}`
      : `/projects/${row.project_id}/collections/${row.id}`,
    memory_count: Number(row.memory_count ?? 0),
  };
}

export async function listCollectionHomes(
  options: {
    teamId?: string;
    project?: string;
    q?: string;
    excludeTeam?: string;
    limit?: number;
    offset?: number;
    id?: string;
    projectIds?: string[];
  } = {},
) {
  const hidden = await getHiddenProjectHandles();
  const params = [
    hidden,
    options.teamId ?? null,
    options.project ?? null,
    options.q?.trim() ?? '',
    options.excludeTeam ?? null,
    options.id ?? null,
    options.limit ?? 100,
    options.offset ?? 0,
    options.projectIds ?? null,
  ];
  const scope = `WHERE ${visibleCollectionPredicate('c', '$1')}
    AND ($2::uuid IS NULL OR ${teamCollectionPredicate('c', '$2')})
    AND ($3::text IS NULL OR p.id::text=$3 OR p.handle=$3)
    AND ($4='' OR position(lower($4) IN lower(c.handle))>0 OR position(lower($4) IN lower(c.name))>0 OR position(lower($4) IN lower(coalesce(c.description,'')))>0)
    AND ($5::uuid IS NULL OR (c.team_id IS DISTINCT FROM $5 AND NOT EXISTS(
      SELECT 1 FROM team_collection_links direct_link WHERE direct_link.team_id=$5 AND direct_link.collection_id=c.id)))
    AND ($6::uuid IS NULL OR c.id=$6) AND ($9::uuid[] IS NULL OR c.project_id=ANY($9))`;
  const rows = await query(
    `WITH eligible AS MATERIALIZED (SELECT c.id,c.handle,c.name,c.description,c.project_id,c.team_id,c.parent_id,
      c.view_mode,c.created_at,c.updated_at,c.home_kind,c.home_id,p.handle AS project_handle,p.name AS project_name,
      p.display_name AS project_display_name,t.name AS team_name,
      CASE WHEN c.team_id=$2 THEN 'owned' WHEN EXISTS(SELECT 1 FROM team_collection_links direct_link
        WHERE direct_link.team_id=$2 AND direct_link.collection_id=c.id) THEN 'linked' ELSE 'inherited' END AS relationship,
      (SELECT count(*) FROM collection_memories cm JOIN memories m ON m.id=cm.memory_id
        JOIN projects mp ON mp.id=m.project_id WHERE cm.collection_id=c.id AND NOT(mp.handle=ANY($1::text[]))
          AND ($3::text IS NULL OR mp.id::text=$3 OR mp.handle=$3)
          AND ($9::uuid[] IS NULL OR mp.id=ANY($9)))::int AS memory_count
    FROM collections c LEFT JOIN projects p ON p.id=c.project_id LEFT JOIN session_teams t ON t.id=c.team_id
    ${scope}
    ) SELECT page.*,counts.total_count FROM (SELECT count(*)::int AS total_count FROM eligible) counts
    LEFT JOIN LATERAL (SELECT * FROM eligible
    ORDER BY CASE WHEN $4<>'' AND lower(handle)=lower($4) THEN 0
      WHEN $4<>'' AND lower(name)=lower($4) THEN 1 ELSE 2 END,
      CASE WHEN team_id=$2 THEN 0 WHEN project_id IS NOT NULL THEN 1 ELSE 2 END,
      coalesce(project_display_name,project_name,team_name),name,home_kind,home_id,id
    LIMIT $7 OFFSET $8) page ON true`,
    params,
  );
  return {
    collections: rows.filter((row) => row.id).map(collectionSummary),
    pagination: {
      total_count: rows[0]?.total_count ?? 0,
      limit: options.limit ?? 100,
      offset: options.offset ?? 0,
      has_more:
        (options.offset ?? 0) + rows.filter((row) => row.id).length <
        (rows[0]?.total_count ?? 0),
    },
  };
}

export async function collectionTeamLinks(collectionId: string) {
  return query(
    `SELECT t.id,t.name,CASE WHEN c.team_id=t.id THEN 'owner' ELSE 'linked' END AS relationship
    FROM session_teams t JOIN collections c ON c.id=$1
    WHERE c.team_id=t.id OR EXISTS(SELECT 1 FROM team_collection_links l WHERE l.team_id=t.id
      AND (l.collection_id=c.id OR l.collection_id=c.parent_id)) ORDER BY t.name,t.id`,
    [collectionId],
  );
}
