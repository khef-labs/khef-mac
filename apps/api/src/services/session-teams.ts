import { query, querySingle, getClient } from '../db/client';
import type { PoolClient } from 'pg';

export interface SessionTeamProject {
  id: string;
  handle: string;
  name: string;
}

export interface SessionTeam {
  id: string;
  name: string;
  description: string | null;
  project_id: string | null;
  project_handle?: string | null;
  project_name?: string | null;
  projects: SessionTeamProject[];
  created_at: string;
  updated_at: string;
  lead_session_id: string | null;
  member_count?: number;
  active_count?: number;
}

export interface SessionTeamMember {
  session_id: string;
  nickname: string | null;
  status: string | null;
  summary: string | null;
  message_count: number | null;
  started_at: string | null;
  ended_at: string | null;
  model: string | null;
  context_window_tokens: number | null;
  last_seen_at: string | null;
  project_handle: string | null;
  added_at: string;
  resumable: boolean;
  file_path: string | null;
}

const TEAM_SELECT = `SELECT
  t.id, t.name, t.description, t.project_id, t.lead_session_id,
  primary_project.handle AS project_handle,
  primary_project.display_name AS project_name,
  COALESCE((
    SELECT jsonb_agg(
      jsonb_build_object('id', p.id, 'handle', p.handle, 'name', p.display_name)
      ORDER BY (p.id = t.project_id) DESC, p.display_name, p.handle
    )
    FROM projects p
    WHERE p.id = t.project_id OR EXISTS (
      SELECT 1 FROM session_team_projects tp
      WHERE tp.team_id = t.id AND tp.project_id = p.id
    )
  ), '[]'::jsonb) AS projects,
  t.created_at, t.updated_at,
  COUNT(m.session_id)::int AS member_count,
  COUNT(CASE WHEN s.status = 'active' THEN 1 END)::int AS active_count
FROM session_teams t
LEFT JOIN projects primary_project ON primary_project.id = t.project_id
LEFT JOIN session_team_members m ON m.team_id = t.id
LEFT JOIN sessions s ON s.id = m.session_id`;

const TEAM_GROUP = 'GROUP BY t.id, primary_project.handle, primary_project.display_name';

export async function listTeams(project?: string): Promise<SessionTeam[]> {
  const filter = project ? `WHERE EXISTS (
    SELECT 1 FROM projects p
    WHERE (p.id::text = $1 OR p.handle = $1)
      AND (p.id = t.project_id OR EXISTS (
        SELECT 1 FROM session_team_projects tp
        WHERE tp.team_id = t.id AND tp.project_id = p.id
      ))
  )` : '';
  return query<SessionTeam>(`${TEAM_SELECT} ${filter} ${TEAM_GROUP} ORDER BY t.updated_at DESC`, project ? [project] : []);
}

export async function getTeam(teamId: string): Promise<SessionTeam | null> {
  return querySingle<SessionTeam>(`${TEAM_SELECT} WHERE t.id = $1 ${TEAM_GROUP}`, [teamId]);
}

export async function getTeamMembers(teamId: string): Promise<SessionTeamMember[]> {
  return query<SessionTeamMember>(
    `SELECT
      m.session_id,
      s.nickname,
      s.status,
      s.summary,
      s.message_count,
      s.started_at,
      s.ended_at,
      s.model,
      s.context_window_tokens,
      s.last_seen_at,
      s.file_path,
      p.handle as project_handle,
      m.added_at,
      CASE WHEN s.file_path IS NOT NULL AND s.id IS NOT NULL THEN true ELSE false END as resumable
    FROM session_team_members m
    LEFT JOIN sessions s ON s.id = m.session_id
    LEFT JOIN projects p ON s.project_id = p.id
    WHERE m.team_id = $1
    ORDER BY m.sort_order, m.added_at`,
    [teamId]
  );
}

export interface LedTeam { id: string; name: string }

// Used in queries where s is the physical session row.
export const LED_TEAMS_SQL = `COALESCE((
  SELECT jsonb_agg(jsonb_build_object('id', lt.id, 'name', lt.name) ORDER BY lt.name, lt.id)
  FROM session_teams lt WHERE lt.lead_session_id = s.id
), '[]'::jsonb)`;

export class UnknownSessionTeamProjectError extends Error {
  constructor(ref: string) { super(`Project not found: ${ref}`); }
}

async function resolveProjectIds(client: PoolClient, refs: string[]): Promise<string[]> {
  const uniqueRefs = [...new Set(refs.map(ref => ref.trim()))];
  if (uniqueRefs.some(ref => !ref)) throw new UnknownSessionTeamProjectError('(empty)');
  if (uniqueRefs.length === 0) return [];
  const { rows } = await client.query<{ id: string; handle: string }>(
    'SELECT id, handle FROM projects WHERE id::text = ANY($1::text[]) OR handle = ANY($1::text[])',
    [uniqueRefs]
  );
  const ids = uniqueRefs.map(ref => {
    const project = rows.find(row => row.id === ref || row.handle === ref);
    if (!project) throw new UnknownSessionTeamProjectError(ref);
    return project.id;
  });
  return [...new Set(ids)];
}

async function replaceProjectLinks(client: PoolClient, teamId: string, ids: string[]): Promise<void> {
  await client.query('DELETE FROM session_team_projects WHERE team_id = $1', [teamId]);
  if (ids.length) {
    await client.query(
      'INSERT INTO session_team_projects (team_id, project_id) SELECT $1, unnest($2::uuid[])',
      [teamId, ids]
    );
  }
}

export async function createTeam(name: string, description?: string, projects: string[] = []): Promise<SessionTeam> {
  const client = await getClient();
  let teamId: string;
  try {
    await client.query('BEGIN');
    const ids = await resolveProjectIds(client, projects);
    const result = await client.query<{ id: string }>(
      'INSERT INTO session_teams (name, description, project_id) VALUES ($1, $2, $3) RETURNING id',
      [name, description || null, ids[0] || null]
    );
    teamId = result.rows[0].id;
    await replaceProjectLinks(client, teamId, ids);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  return (await getTeam(teamId))!;
}

export async function updateTeam(teamId: string, data: { name?: string; description?: string; projects?: string[]; lead_session_id?: string | null }): Promise<SessionTeam | null> {
  if (data.name === undefined && data.description === undefined && data.projects === undefined && data.lead_session_id === undefined) return getTeam(teamId);
  const client = await getClient();
  try {
    await client.query('BEGIN');
    const ids = data.projects === undefined ? undefined : await resolveProjectIds(client, data.projects);
    const sets: string[] = [];
    const params: unknown[] = [];
    if (data.name !== undefined) { params.push(data.name); sets.push(`name = $${params.length}`); }
    if (data.description !== undefined) { params.push(data.description); sets.push(`description = $${params.length}`); }
    if (ids !== undefined) { params.push(ids[0] || null); sets.push(`project_id = $${params.length}`); }
    if (data.lead_session_id !== undefined) { params.push(data.lead_session_id); sets.push(`lead_session_id = $${params.length}`); }
    params.push(teamId);
    const result = await client.query<{ id: string }>(
      `UPDATE session_teams SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING id`,
      params
    );
    if (!result.rowCount) { await client.query('ROLLBACK'); return null; }
    if (ids !== undefined) await replaceProjectLinks(client, teamId, ids);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  return getTeam(teamId);
}

export async function deleteTeam(teamId: string): Promise<boolean> {
  const result = await query(`DELETE FROM session_teams WHERE id = $1`, [teamId]);
  return (result as any).length !== undefined || true;
}

export async function addMembers(teamId: string, sessionIds: string[]): Promise<number> {
  if (sessionIds.length === 0) return 0;

  // Get current max sort_order for this team
  const maxRow = await querySingle<{ max_order: number }>(
    `SELECT COALESCE(MAX(sort_order), -1) as max_order FROM session_team_members WHERE team_id = $1`,
    [teamId]
  );
  const startOrder = (maxRow?.max_order ?? -1) + 1;

  const values = sessionIds.map((_, i) => `($1, $${i + 2}, ${startOrder + i})`).join(', ');
  const params = [teamId, ...sessionIds];

  await query(
    `INSERT INTO session_team_members (team_id, session_id, sort_order)
     VALUES ${values}
     ON CONFLICT DO NOTHING`,
    params
  );

  return sessionIds.length;
}

export async function reorderMembers(teamId: string, sessionIds: string[]): Promise<void> {
  // Update sort_order for each session in the given order
  const cases = sessionIds.map((id, i) => `WHEN session_id = '${id}' THEN ${i}`).join(' ');
  await query(
    `UPDATE session_team_members SET sort_order = CASE ${cases} END WHERE team_id = $1 AND session_id = ANY($2)`,
    [teamId, sessionIds]
  );
}

export async function removeMember(teamId: string, sessionId: string): Promise<boolean> {
  await query(
    `DELETE FROM session_team_members WHERE team_id = $1 AND session_id = $2`,
    [teamId, sessionId]
  );
  return true;
}

export async function broadcastToTeam(
  teamId: string,
  fromSessionId: string,
  content: string
): Promise<string[]> {
  // Get active member session IDs
  const members = await query<{ id: string }>(
    `SELECT m.session_id
     FROM session_team_members m
     JOIN sessions s ON s.id = m.session_id
     WHERE m.team_id = $1 AND s.status = 'active' AND m.session_id != $2`,
    [teamId, fromSessionId]
  );

  return members.map(m => m.id);
}
