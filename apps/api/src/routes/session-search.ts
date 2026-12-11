import { LED_TEAMS_SQL, type LedTeam } from '../services/session-teams';
/**
 * Session search routes.
 * Full-text search across session transcripts.
 */

import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import * as fs from 'fs';
import { query, querySingle, getClient } from '../db/client';
import { computeContextBudget, resolveBudgetMemories } from '../services/context-budget';
import { triggerSessionSync, getSessionSyncStatus } from '../services/session-worker';
import { markdownToSlack } from '../services/markdown-to-slack';
import { readSessionByFilePath } from '../services/sessions';
import { SESSION_PATHS, loadSessionProjectMap, syncOneSessionFile } from '../services/session-sync';
import { grepSessions, type GrepOptions } from '../services/session-grep';
import { reconcileSessionDocsInBackground } from '../services/summary-embeddings';
import { getHiddenProjectHandles } from '../utils/hidden-projects';
import { isUuid } from '../utils/uuid';
import {
  getSessionIdentityScopeByName,
  getSessionIdentityScopeForSession,
  SessionIdentityValidationError,
  type SessionIdentityScope,
} from '../services/session-identities';
import { getPhysFootprint } from './stats';
import { MESSAGES_SINCE_COMPACTION_SQL } from '../services/session-metrics';

function formatMemoryBytes(bytes: number): string {
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  const value = bytes / Math.pow(1024, i);
  return `${parseFloat(value.toFixed(1))} ${units[i]}`;
}

/**
 * Parse the `Session coverage: <earliest> – <latest>` anchor line that
 * the summarize and consolidate prompts emit at the top of every session
 * summary they generate. Looked for on the first non-empty line of the
 * snapshot's content head.
 *
 * Returns `{ earliest: null, latest: null }` if the line is absent or
 * carries the `unknown` sentinel. ISO timestamps are kept verbatim — the
 * UI parses them back into Date objects for rendering.
 *
 * Accepts both the en dash `–` (U+2013) and an ASCII `-` as the
 * separator, with optional whitespace around it. Tolerates `\r\n` line
 * endings in case a hand-edit drops Windows newlines into a snapshot.
 */
const COVERAGE_LINE = /^\s*Session coverage:\s+(\S+)\s*[–-]\s*(\S+)\s*$/m;
export function parseCoverageLine(contentHead: string | null): {
  earliest: string | null;
  latest: string | null;
} {
  if (!contentHead) return { earliest: null, latest: null };
  // Constrain the scan to the first non-empty line so a coverage-like
  // string buried deeper in the content can't be promoted to provenance.
  const firstLine = contentHead.replace(/^\s*\n+/, '').split(/\r?\n/, 1)[0] ?? '';
  const m = firstLine.match(COVERAGE_LINE);
  if (!m) return { earliest: null, latest: null };
  const [, earliest, latest] = m;
  // `Session coverage: unknown` (or any single-token form) yields no
  // dates — the regex needs two tokens around the separator.
  if (!earliest || !latest) return { earliest: null, latest: null };
  return { earliest, latest };
}

interface SessionListQuery {
  assistant?: string;
  project?: string;
  q?: string;
  meta_q?: string;
  has_summary?: string;
  name_q?: string;
  nickname?: string;
  session_id?: string;
  session_ids?: string;
  no_summary?: string;
  no_nickname?: string;
  max_messages?: string;
  limit?: string;
  offset?: string;
  sort?: 'started_at' | 'ended_at' | 'updated_at' | 'file_size' | 'name' | 'project' | 'message_count';
  order?: 'asc' | 'desc';
  includeHidden?: string;
}

/**
 * Sort key -> SQL expression. The value is interpolated into ORDER BY, so this
 * map is the allowlist: never build an order clause from raw user input.
 *
 * 'name' sorts by the display label the UI actually shows (nickname first,
 * falling back to the session name), and 'project' sorts by the joined project
 * label rather than the opaque project_id.
 */
const SORT_EXPRESSIONS: Record<string, string> = {
  started_at: 's.started_at',
  ended_at: 's.ended_at',
  updated_at: 's.updated_at',
  file_size: 's.file_size',
  name: 'LOWER(COALESCE(NULLIF(s.nickname, \'\'), s.name))',
  project: 'LOWER(COALESCE(p.display_name, p.name, p.handle))',
  message_count: 'COALESCE(s.message_count, 0)',
};

interface SessionRow {
  id: string;
  assistant_handle: string;
  assistant_name: string;
  project_id: string | null;
  project_handle: string | null;
  project_display_name: string | null;
  project_name: string | null;
  name: string | null;
  summary: string | null;
  message_count: number | null;
  messages_since_compaction: number | null;
  file_size: string;
  file_path: string;
  started_at: Date | null;
  ended_at: Date | null;
  created_at: Date;
  updated_at: Date;
  nickname: string | null;
  led_teams: LedTeam[];
  model: string | null;
  current_model: string | null;
  reasoning_effort: string | null;
  total_input_tokens: string | null;
  total_output_tokens: string | null;
  context_window_tokens: string | null;
  context_prose_chars: string | null;
  context_tool_result_chars: string | null;
  context_baseline_tokens: string | null;
  context_baseline_at: Date | null;
  context_baseline_shared_tokens: string | null;
  chunk_count: string;
  search_excerpt?: string | null;
  pid: number | null;
  status: string | null;
  /** Only selected by the list query — see the has_summary columns there. */
  has_summary?: boolean | null;
  summary_updated_at?: Date | null;
}

interface SessionSearchResult {
  id: string;
  nickname: string | null;
  assistant_handle: string;
  project_id: string | null;
  project_handle: string | null;
  name: string | null;
  summary: string | null;
  excerpt: string;
  chunk_index: number;
  match_count: number;
  rank: number;
}

async function maybeGetIdentityScopeByName(name: string) {
  try {
    return await getSessionIdentityScopeByName(name);
  } catch (err) {
    if (err instanceof SessionIdentityValidationError) return null;
    throw err;
  }
}

async function resolveSessionByIdParam(id: string): Promise<{ id: string } | null> {
  // Sessions have one identifier: sessions.id (the file UUID). The grace-period
  // translation of pre-consolidation DB uuids ended with session_id_migration_map.
  return querySingle<{ id: string }>(
    'SELECT id FROM sessions WHERE id = $1',
    [id]
  );
}

function formatIdentityScope(scope: SessionIdentityScope | null) {
  if (!scope) return null;
  return {
    id: scope.identity.id,
    name: scope.identity.name,
    normalized_name: scope.identity.normalized_name,
    current_session_id: scope.identity.current_session_id,
    members: scope.members.map((member) => ({
      session_id: member.session_id,
      nickname: member.nickname,
      status: member.status,
      file_path: member.file_path,
      joined_at: member.joined_at,
      is_current: member.is_current,
    })),
  };
}

async function addNamedSessionScopeCondition(
  conditions: string[],
  params: any[],
  paramIndex: number,
  name: string,
  opts: { legacyPrefix: boolean }
): Promise<number> {
  const normalized = name.toLowerCase().trim();
  const scope = await maybeGetIdentityScopeByName(normalized);
  const memberIds = scope?.members.map((member) => member.session_id) ?? [];

  if (memberIds.length > 0) {
    conditions.push(`s.id = ANY($${paramIndex}::text[])`);
    params.push(memberIds);
    return paramIndex + 1;
  }

  conditions.push(
    opts.legacyPrefix
      ? `s.nickname ILIKE $${paramIndex} || '%'`
      : `LOWER(s.nickname) = $${paramIndex}`
  );
  params.push(normalized);
  return paramIndex + 1;
}

function formatSession(r: SessionRow, checkResumable = false) {
  return {
    id: r.id,
    assistant: {
      handle: r.assistant_handle,
      name: r.assistant_name,
    },
    project: r.project_id ? {
      id: r.project_id,
      handle: r.project_handle,
      display_name: r.project_display_name,
      name: r.project_name,
    } : null,
    name: r.name,
    nickname: r.nickname,
    led_teams: r.led_teams,
    summary: r.summary,
    message_count: r.message_count,
    messages_since_compaction: r.messages_since_compaction,
    file_size: parseInt(r.file_size, 10),
    file_path: r.file_path,
    chunk_count: parseInt(r.chunk_count, 10),
    started_at: r.started_at?.toISOString() ?? null,
    ended_at: r.ended_at?.toISOString() ?? null,
    created_at: r.created_at.toISOString(),
    updated_at: r.updated_at.toISOString(),
    model: r.model ?? null,
    current_model: r.current_model ?? null,
    reasoning_effort: r.reasoning_effort ?? null,
    total_input_tokens: r.total_input_tokens ? parseInt(r.total_input_tokens, 10) : null,
    total_output_tokens: r.total_output_tokens ? parseInt(r.total_output_tokens, 10) : null,
    context_window_tokens: r.context_window_tokens ? parseInt(r.context_window_tokens, 10) : null,
    context_prose_chars: r.context_prose_chars != null ? parseInt(r.context_prose_chars, 10) : null,
    context_tool_result_chars: r.context_tool_result_chars != null ? parseInt(r.context_tool_result_chars, 10) : null,
    context_baseline_tokens: r.context_baseline_tokens != null ? parseInt(r.context_baseline_tokens, 10) : null,
    context_baseline_at: r.context_baseline_at ? r.context_baseline_at.toISOString() : null,
    context_baseline_shared_tokens: r.context_baseline_shared_tokens != null ? parseInt(r.context_baseline_shared_tokens, 10) : null,
    pid: r.pid ?? null,
    status: r.status ?? null,
    ...(r.has_summary === undefined ? {} : {
      has_summary: !!r.has_summary,
      summary_updated_at: r.summary_updated_at?.toISOString() ?? null,
    }),
    ...(r.search_excerpt ? { search_excerpt: r.search_excerpt } : {}),
    ...(checkResumable ? { resumable: r.file_path ? fs.existsSync(r.file_path) : false } : {}),
  };
}

export default async function sessionSearchRoutes(fastify: FastifyInstance) {
  /**
   * GET /api/sessions/counts - Per-assistant session totals
   * Returns an array of { assistant_handle, assistant_name, total, active } for all assistants with sessions.
   */
  fastify.get('/counts', async (_request: FastifyRequest, _reply: FastifyReply) => {
    const sessionHandles = Object.keys(SESSION_PATHS);
    const rows = await query<{
      assistant_handle: string;
      assistant_name: string;
      total: string;
      active: string;
    }>(`
      SELECT
        a.handle as assistant_handle,
        a.name as assistant_name,
        COUNT(s.id) as total,
        COUNT(s.id) FILTER (WHERE s.status = 'active') as active
      FROM assistants a
      LEFT JOIN sessions s ON s.assistant_id = a.id
      WHERE a.handle = ANY($1)
      GROUP BY a.id, a.handle, a.name
      ORDER BY a.name
    `, [sessionHandles]);

    return {
      counts: rows.map(r => ({
        assistant_handle: r.assistant_handle,
        assistant_name: r.assistant_name,
        total: parseInt(r.total, 10),
        active: parseInt(r.active, 10),
      })),
    };
  });

  /**
   * GET /api/sessions - List sessions
   */
  fastify.get('/', async (
    request: FastifyRequest<{ Querystring: SessionListQuery }>,
    reply: FastifyReply
  ) => {
    const { assistant, project, q, meta_q, name_q, nickname, session_id, session_ids, no_summary, has_summary, no_nickname, max_messages, limit = '50', offset = '0', sort: rawSort = 'started_at', order = 'desc', includeHidden } = request.query;
    const sortExpression = SORT_EXPRESSIONS[rawSort] ?? SORT_EXPRESSIONS.started_at;
    // Resolved through an allowlist for the same reason as sort — the value is
    // interpolated into ORDER BY. Anything unrecognized falls back to DESC.
    const sortDirection = order?.toLowerCase() === 'asc' ? 'ASC' : 'DESC';
    const limitNum = Math.min(parseInt(limit, 10) || 50, 100);
    const offsetNum = parseInt(offset, 10) || 0;

    const conditions: string[] = [];
    const params: any[] = [];
    let paramIndex = 1;
    let qParamIndex: number | null = null;

    if (assistant) {
      conditions.push(`a.handle = $${paramIndex++}`);
      params.push(assistant);
    }

    if (project) {
      conditions.push(`(p.handle = $${paramIndex} OR p.name = $${paramIndex} OR p.id::text = $${paramIndex})`);
      params.push(project);
      paramIndex++;
    }

    if (includeHidden !== 'true') {
      const hiddenHandles = await getHiddenProjectHandles();
      if (hiddenHandles.length > 0) {
        conditions.push(`(p.handle IS NULL OR p.handle <> ALL($${paramIndex}))`);
        params.push(hiddenHandles);
        paramIndex++;
      }
    }

    if (session_id) {
      // Partial match: prefix OR suffix on the file-based session_id
      const sid = session_id.toLowerCase();
      conditions.push(`(s.id::text ILIKE $${paramIndex} || '%' OR s.id::text ILIKE '%' || $${paramIndex})`);
      params.push(sid);
      paramIndex++;
    }

    if (session_ids) {
      const ids = Array.from(new Set(
        session_ids.split(',').map(id => id.trim()).filter(Boolean)
      ));
      if (ids.length > 100) {
        return reply.status(400).send({ error: 'session_ids accepts at most 100 comma-separated IDs' });
      }
      if (ids.length > 0) {
        conditions.push(`s.id = ANY($${paramIndex++}::varchar[])`);
        params.push(ids);
      }
    }

    if (nickname) {
      // Resolve a durable named identity first. If no identity exists yet,
      // preserve the original prefix match against legacy stored nicknames.
      paramIndex = await addNamedSessionScopeCondition(conditions, params, paramIndex, nickname, { legacyPrefix: true });
    }

    if (has_summary === 'true') {
      // Mirrors the has_summary select column: a short description on the
      // session, or a live snapshot on it or on an identity it belongs to.
      conditions.push(`((s.summary IS NOT NULL AND s.summary <> '') OR EXISTS (
        SELECT 1 FROM session_summary_snapshots fss
        WHERE fss.trashed_at IS NULL AND fss.session_id = s.id
      ) OR EXISTS (
        SELECT 1 FROM session_summary_snapshots fssi
        JOIN session_identity_members fsim ON fsim.identity_id = fssi.identity_id
        WHERE fssi.trashed_at IS NULL AND fsim.session_id = s.id
      ))`);
    }

    if (no_summary === 'true') {
      conditions.push(`(s.summary IS NULL OR s.summary = '')`);
    }

    if (no_nickname === 'true') {
      conditions.push(`(s.nickname IS NULL OR s.nickname = '')`);
    }

    if (max_messages) {
      const maxMsgs = parseInt(max_messages, 10);
      if (!isNaN(maxMsgs)) {
        conditions.push(`COALESCE(s.message_count, 0) <= $${paramIndex++}`);
        params.push(maxMsgs);
      }
    }

    if (name_q) {
      // Narrow search across the session's own name and nickname only.
      // Unlike meta_q this deliberately excludes summary and project so a
      // filter labelled "name" cannot match summary prose that merely
      // mentions the term.
      conditions.push(`(
        s.name ILIKE '%' || $${paramIndex} || '%'
        OR s.nickname ILIKE '%' || $${paramIndex} || '%'
      )`);
      params.push(name_q.toLowerCase().trim());
      paramIndex++;
    }

    if (meta_q) {
      // Metadata search across session name, nickname, short summary label,
      // and project handle/name — backs the UI "Summary" search mode so old
      // sessions are findable without loading every transcript chunk.
      conditions.push(`(
        s.name ILIKE '%' || $${paramIndex} || '%'
        OR s.nickname ILIKE '%' || $${paramIndex} || '%'
        OR s.summary ILIKE '%' || $${paramIndex} || '%'
        OR p.handle ILIKE '%' || $${paramIndex} || '%'
        OR p.name ILIKE '%' || $${paramIndex} || '%'
      )`);
      params.push(meta_q.toLowerCase().trim());
      paramIndex++;
    }

    if (q) {
      qParamIndex = paramIndex;
      // Substring search across session chunk content (messages, tool calls)
      conditions.push(`EXISTS (
        SELECT 1 FROM session_chunks sc
        WHERE sc.session_id = s.id
        AND sc.content ILIKE '%' || $${paramIndex++} || '%'
      )`);
      params.push(q);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    // s.id breaks ties so paging stays stable when the sort column has
    // duplicates (e.g. many sessions sharing a project or message_count).
    const orderClause = `ORDER BY ${sortExpression} ${sortDirection} NULLS LAST, s.id DESC`;

    // When searching, extract a ~200 char excerpt around the first match
    const excerptColumn = qParamIndex !== null
      ? `, (SELECT substring(sc.content FROM greatest(1, position(lower($${qParamIndex}) in lower(sc.content)) - 80) FOR 200)
           FROM session_chunks sc
           WHERE sc.session_id = s.id AND sc.content ILIKE '%' || $${qParamIndex} || '%'
           LIMIT 1) as search_excerpt`
      : '';

    const sql = `
      SELECT
        s.id,
        a.handle as assistant_handle,
        a.name as assistant_name,
        s.project_id,
        p.handle as project_handle,
        p.display_name as project_display_name, p.name as project_name,
        s.name,
        s.nickname,
        ${LED_TEAMS_SQL} AS led_teams,
        s.summary,
        s.message_count,
        ${MESSAGES_SINCE_COMPACTION_SQL} AS messages_since_compaction,
        s.file_size,
        s.file_path,
        s.started_at,
        s.ended_at,
        s.created_at,
        s.updated_at,
        s.model,
      s.current_model,
      s.reasoning_effort,
        s.total_input_tokens,
        s.total_output_tokens,
        s.context_window_tokens,
        s.context_prose_chars,
        s.context_tool_result_chars,
        s.context_baseline_tokens,
        s.context_baseline_at,
        s.context_baseline_shared_tokens,
        s.pid,
        s.status,
        (SELECT COUNT(*) FROM session_chunks sc WHERE sc.session_id = s.id) as chunk_count,
        -- Whether the row has anything summary-like to read, for the list's
        -- marker: the short description on the session, or a live snapshot.
        -- The description is far more common (288 rows vs 33 at time of writing),
        -- so it is checked first and short-circuits the snapshot lookups.
        -- The snapshot half is deliberately two EXISTS rather than one with an
        -- OR: the OR form defeats the partial index and re-scans the snapshot
        -- table once per returned row, while this lets the planner hash each
        -- subplan a single time. A snapshot can attach to the session directly
        -- or to an identity it belongs to.
        ((s.summary IS NOT NULL AND s.summary <> '')
         OR EXISTS (
           SELECT 1 FROM session_summary_snapshots sss
           WHERE sss.trashed_at IS NULL AND sss.session_id = s.id
         ) OR EXISTS (
           SELECT 1 FROM session_summary_snapshots sssi
           JOIN session_identity_members sim ON sim.identity_id = sssi.identity_id
           WHERE sssi.trashed_at IS NULL AND sim.session_id = s.id
         )) as has_summary,
        GREATEST(
          (SELECT MAX(ssd.created_at) FROM session_summary_snapshots ssd
            WHERE ssd.trashed_at IS NULL AND ssd.session_id = s.id),
          (SELECT MAX(ssdi.created_at) FROM session_summary_snapshots ssdi
            JOIN session_identity_members simd ON simd.identity_id = ssdi.identity_id
            WHERE ssdi.trashed_at IS NULL AND simd.session_id = s.id)
        ) as summary_updated_at
        ${excerptColumn}
      FROM sessions s
      JOIN assistants a ON a.id = s.assistant_id
      LEFT JOIN projects p ON p.id = s.project_id
      ${whereClause}
      ${orderClause}
      LIMIT $${paramIndex++} OFFSET $${paramIndex++}
    `;

    params.push(limitNum, offsetNum);

    const rows = await query<SessionRow>(sql, params);

    // Get total count
    const countSql = `
      SELECT COUNT(*) as count
      FROM sessions s
      JOIN assistants a ON a.id = s.assistant_id
      LEFT JOIN projects p ON p.id = s.project_id
      ${whereClause}
    `;
    const countResult = await querySingle<{ count: string }>(countSql, params.slice(0, -2));
    const total = parseInt(countResult?.count ?? '0', 10);

    const sessions = rows.map(r => formatSession(r));

    return {
      sessions,
      pagination: {
        total,
        limit: limitNum,
        offset: offsetNum,
      },
    };
  });

  /**
   * GET /api/sessions/search - Full-text search in session content
   */
  fastify.get('/search', async (
    request: FastifyRequest<{ Querystring: { q: string; assistant?: string; project?: string; session_id?: string; session_name?: string; exclude_session_id?: string; limit?: string; includeHidden?: string } }>,
    reply: FastifyReply
  ) => {
    const { q, assistant, project, session_id, session_name, exclude_session_id, limit = '20', includeHidden } = request.query;

    if (!q || q.trim().length < 2) {
      return reply.status(400).send({ error: 'Query must be at least 2 characters' });
    }

    const limitNum = Math.min(parseInt(limit, 10) || 20, 50);

    const conditions: string[] = [];
    const params: any[] = [q];
    let paramIndex = 2;

    if (assistant) {
      conditions.push(`a.handle = $${paramIndex++}`);
      params.push(assistant);
    }

    if (project) {
      conditions.push(`(p.handle = $${paramIndex} OR p.name = $${paramIndex} OR p.id::text = $${paramIndex})`);
      params.push(project);
      paramIndex++;
    }

    if (session_name) {
      paramIndex = await addNamedSessionScopeCondition(conditions, params, paramIndex, session_name, { legacyPrefix: false });
    } else if (session_id && !isUuid(session_id)) {
      paramIndex = await addNamedSessionScopeCondition(conditions, params, paramIndex, session_id, { legacyPrefix: false });
    } else if (session_id) {
      conditions.push(`s.id = $${paramIndex++}`);
      params.push(session_id);
    }

    if (exclude_session_id) {
      conditions.push(`s.id != $${paramIndex++}`);
      params.push(exclude_session_id);
    }

    if (includeHidden !== 'true') {
      const hiddenHandles = await getHiddenProjectHandles();
      if (hiddenHandles.length > 0) {
        conditions.push(`(p.handle IS NULL OR p.handle <> ALL($${paramIndex++}))`);
        params.push(hiddenHandles);
      }
    }

    const whereClause = conditions.length > 0 ? `AND ${conditions.join(' AND ')}` : '';

    // Build a word-level regex from the query so a partial summary match (e.g.
    // summary mentions "voice" but not "khef" or "update") still triggers the
    // boost. plainto_tsquery uses AND semantics and would otherwise require every
    // stem to be present in the summary.
    const queryTokens = Array.from(new Set(
      q.toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(t => t.length >= 3 && !['the','and','for','with','this','that','from','was','were','are','you','your','have','has','not','but','any','all','what','how','why','when','who','can','get','set','use','using','into'].includes(t))
        .map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    ));
    const summaryPattern = queryTokens.length > 0
      ? `\\y(${queryTokens.join('|')})\\y`
      : null;

    const summaryPatternParamIndex = summaryPattern ? paramIndex++ : null;
    if (summaryPattern) params.push(summaryPattern);

    const summaryBoostExpr = summaryPatternParamIndex
      ? `CASE
            WHEN s.summary IS NOT NULL AND s.summary ~* $${summaryPatternParamIndex} THEN 2.0
            WHEN s.name IS NOT NULL AND s.name ~* $${summaryPatternParamIndex} THEN 1.5
            ELSE 1.0
          END`
      : '1.0';

    // Return sessions, not chunks. Without the DISTINCT ON pass, one long
    // session with many hits can consume the entire result limit and hide every
    // other matching session. Exact phrase and lexical relevance determine the
    // best excerpt; recency only breaks ties between otherwise equal matches.
    const sql = `
      WITH best_session_matches AS (
        SELECT DISTINCT ON (s.id)
          s.id,
          s.nickname,
          a.handle as assistant_handle,
          p.id::text as project_id,
          p.handle as project_handle,
          s.name,
          s.summary,
          s.started_at,
          sc.chunk_index,
          COUNT(*) OVER (PARTITION BY s.id)::int as match_count,
          ts_headline('english', sc.content, plainto_tsquery('english', $1),
            'MaxWords=50, MinWords=20, StartSel=<<, StopSel=>>') as excerpt,
          (
            CASE
              WHEN POSITION(LOWER($1) IN LOWER(sc.content)) > 0 THEN 1.0
              ELSE 0.0
            END
            + ts_rank_cd(
                to_tsvector('english', sc.content),
                plainto_tsquery('english', $1),
                32
              ) * ${summaryBoostExpr}
          ) as rank
        FROM session_chunks sc
        JOIN sessions s ON s.id = sc.session_id
        JOIN assistants a ON a.id = s.assistant_id
        LEFT JOIN projects p ON p.id = s.project_id
        WHERE to_tsvector('english', sc.content) @@ plainto_tsquery('english', $1)
        ${whereClause}
        ORDER BY s.id, rank DESC, sc.chunk_index DESC
      )
      SELECT *
      FROM best_session_matches
      ORDER BY rank DESC, started_at DESC NULLS LAST, id DESC
      LIMIT $${paramIndex++}
    `;

    params.push(limitNum);

    const rows = await query<SessionSearchResult>(sql, params);

    const results = rows.map(r => ({
      id: r.id,
      nickname: r.nickname || null,
      assistant_handle: r.assistant_handle,
      project_id: r.project_id || null,
      project_handle: r.project_handle,
      name: r.name,
      summary: r.summary,
      chunk_index: r.chunk_index,
      match_count: r.match_count,
      excerpt: r.excerpt,
      rank: r.rank,
    }));

    return { results, query: q };
  });

  /** GET /api/sessions/chunks/:chunkId - Resolve a UI-copied chunk UUID. */
  fastify.get('/chunks/:chunkId', async (
    request: FastifyRequest<{ Params: { chunkId: string } }>,
    reply: FastifyReply
  ) => {
    const { chunkId } = request.params;
    if (!isUuid(chunkId)) {
      return reply.status(400).send({ error: 'chunkId must be a UUID' });
    }

    const row = await querySingle<{
      chunk_id: string;
      session_id: string;
      chunk_index: number;
      chunk_message_count: number | null;
      content: string;
      nickname: string | null;
      session_name: string | null;
      summary: string | null;
      session_message_count: number | null;
      started_at: Date | null;
      ended_at: Date | null;
      assistant_handle: string;
      assistant_name: string;
      project_id: string | null;
      project_handle: string | null;
      project_name: string | null;
      project_display_name: string | null;
    }>(
      `SELECT sc.id AS chunk_id,
              sc.session_id,
              sc.chunk_index,
              sc.message_count AS chunk_message_count,
              sc.content,
              s.nickname,
              s.name AS session_name,
              s.summary,
              s.message_count AS session_message_count,
              s.started_at,
              s.ended_at,
              a.handle AS assistant_handle,
              a.name AS assistant_name,
              p.id AS project_id,
              p.handle AS project_handle,
              p.name AS project_name,
              p.display_name AS project_display_name
         FROM session_chunks sc
         JOIN sessions s ON s.id = sc.session_id
         JOIN assistants a ON a.id = s.assistant_id
         LEFT JOIN projects p ON p.id = s.project_id
        WHERE sc.id = $1`,
      [chunkId]
    );

    if (!row) {
      return reply.status(404).send({ error: 'Session chunk not found' });
    }

    return {
      chunk: {
        id: row.chunk_id,
        session_id: row.session_id,
        chunk_index: row.chunk_index,
        message_count: row.chunk_message_count,
        content: row.content,
      },
      session: {
        id: row.session_id,
        nickname: row.nickname,
        name: row.session_name,
        summary: row.summary,
        message_count: row.session_message_count,
        started_at: row.started_at,
        ended_at: row.ended_at,
        assistant: {
          handle: row.assistant_handle,
          name: row.assistant_name,
        },
        project: row.project_id ? {
          id: row.project_id,
          handle: row.project_handle,
          name: row.project_name,
          display_name: row.project_display_name,
        } : null,
      },
    };
  });

  /**
   * GET /api/sessions/:id/context-budget - What fills the session's baseline
   * context (system prompt, instructions, tool schemas): the measured baseline
   * from the sessions row, per-input estimates sized from the project and user
   * config roots plus the MCP tools manifest, and the residual between them.
   */
  fastify.get('/:id/context-budget', async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply
  ) => {
    const { id } = request.params;
    const row = await querySingle<{
      id: string;
      context_baseline_tokens: string | null;
      context_baseline_at: Date | null;
      context_baseline_shared_tokens: string | null;
      project_path: string | null;
      project_id: string | null;
    }>(
      `SELECT s.id, s.context_baseline_tokens, s.context_baseline_at, s.context_baseline_shared_tokens, p.path AS project_path, p.id AS project_id
         FROM sessions s
         LEFT JOIN projects p ON p.id = s.project_id
        WHERE s.id = $1`,
      [id]
    );
    if (!row) {
      return reply.status(404).send({ error: 'Session not found' });
    }
    const budget = await computeContextBudget({
      projectPath: row.project_path,
      baselineTokens: row.context_baseline_tokens === null ? null : parseInt(row.context_baseline_tokens, 10),
      baselineAt: row.context_baseline_at,
      baselineSharedTokens: row.context_baseline_shared_tokens === null ? null : parseInt(row.context_baseline_shared_tokens, 10),
    });
    await resolveBudgetMemories(budget, row.project_id);
    return { session_id: row.id, budget };
  });

  fastify.get('/:id', async (
    request: FastifyRequest<{ Params: { id: string }; Querystring: { include_chunks?: string } }>,
    reply: FastifyReply
  ) => {
    const { id } = request.params;
    const includeChunks = request.query.include_chunks === 'true';

    const session = await querySingle<SessionRow>(`
      SELECT
        s.id,
        a.handle as assistant_handle,
        a.name as assistant_name,
        s.project_id,
        p.handle as project_handle,
        p.display_name as project_display_name, p.name as project_name,
        s.name,
        s.nickname,
        ${LED_TEAMS_SQL} AS led_teams,
        s.summary,
        s.message_count,
        s.file_size,
        s.file_path,
        s.started_at,
        s.ended_at,
        s.created_at,
        s.updated_at,
        s.model,
      s.current_model,
      s.reasoning_effort,
        s.total_input_tokens,
        s.total_output_tokens,
        s.context_window_tokens,
        s.context_prose_chars,
        s.context_tool_result_chars,
        s.context_baseline_tokens,
        s.context_baseline_at,
        s.context_baseline_shared_tokens,
        s.pid,
        s.status,
        (SELECT COUNT(*) FROM session_chunks sc WHERE sc.session_id = s.id) as chunk_count
      FROM sessions s
      JOIN assistants a ON a.id = s.assistant_id
      LEFT JOIN projects p ON p.id = s.project_id
      WHERE s.id = $1
    `, [id]);

    if (!session) {
      return reply.status(404).send({ error: 'Session not found' });
    }

    let chunks: Array<{ id: string; chunk_index: number; content: string; message_count: number | null }> | undefined;

    if (includeChunks) {
      const chunkRows = await query<{ id: string; chunk_index: number; content: string; message_count: number | null }>(
        'SELECT id, chunk_index, content, message_count FROM session_chunks WHERE session_id = $1 ORDER BY chunk_index',
        [session.id]
      );
      chunks = chunkRows;
    }

    return {
      session: formatSession(session, true),
      chunks,
    };
  });

  /**
   * PATCH /api/sessions/:id - Update session metadata (summary, name)
   */
  fastify.patch('/:id', async (
    request: FastifyRequest<{ Params: { id: string }; Body: { summary?: string; name?: string } }>,
    reply: FastifyReply
  ) => {
    const { id } = request.params;
    const { summary, name } = request.body || {};

    if (summary === undefined && name === undefined) {
      return reply.status(400).send({ error: 'At least one field (summary, name) is required' });
    }

    // One identifier: sessions.id.
    const session = await querySingle<{ id: string }>('SELECT id FROM sessions WHERE id = $1', [id]);
    if (!session) {
      return reply.status(404).send({ error: 'Session not found' });
    }

    const sets: string[] = [];
    const params: any[] = [];
    let paramIndex = 1;

    if (summary !== undefined) {
      sets.push(`summary = $${paramIndex++}`);
      params.push(summary);
    }
    if (name !== undefined) {
      sets.push(`name = $${paramIndex++}`);
      params.push(name);
    }

    params.push(session.id);
    const result = await querySingle<{ id: string; summary: string | null; name: string | null; updated_at: string }>(
      `UPDATE sessions SET ${sets.join(', ')}, updated_at = NOW() WHERE id = $${paramIndex} RETURNING id, summary, name, updated_at`,
      params
    );

    return { session: result };
  });

  /**
   * GET /api/sessions/:id/raw - Paginated raw transcript entries from the session's file_path.
   * Assistant-agnostic — works for both Claude `<projectDir>/<id>.jsonl` and Codex
   * `YYYY/MM/DD/<id>.jsonl` since the path is read from the synced sessions row.
   */
  fastify.get('/:id/raw', async (
    request: FastifyRequest<{
      Params: { id: string };
      Querystring: { limit?: string; offset?: string; tail?: string; q?: string };
    }>,
    reply: FastifyReply
  ) => {
    const { id } = request.params;
    const limit = request.query.limit ? parseInt(request.query.limit, 10) : 100;
    const offset = request.query.offset ? parseInt(request.query.offset, 10) : 0;
    const tail = request.query.tail ? parseInt(request.query.tail, 10) : undefined;

    let row = await querySingle<{ id: string; file_path: string }>(
      'SELECT id, file_path FROM sessions WHERE id = $1',
      [id]
    );
    if (!row) {
      row = await querySingle<{ id: string; file_path: string }>(
        'SELECT id, file_path FROM sessions WHERE id = $1',
        [id]
      );
    }
    if (!row) return reply.status(404).send({ error: 'Session not found' });

    const result = await readSessionByFilePath(row.file_path, row.id, {
      limit,
      offset,
      tail,
      q: request.query.q,
    });
    if (!result) return reply.status(404).send({ error: 'Session file not found on disk' });
    return result;
  });

  /**
   * GET /api/sessions/:id/compactions - List compaction events for a session.
   * Each row is a chunk that matched a /compact continuation prompt or a Codex
   * context-compaction marker, materialized into session_compactions by the sync.
   * Ordered by chunk_index DESC (most recent compaction first), so the UI's
   * #N numbering counts from the newest.
   */
  fastify.get('/:id/compactions', async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply
  ) => {
    const { id } = request.params;

    const session = await resolveSessionByIdParam(id);
    if (!session) return reply.status(404).send({ error: 'Session not found' });
    const identityScope = await getSessionIdentityScopeForSession(session.id);
    const identityMemberIds = identityScope?.members.map((member) => member.session_id) ?? [session.id];

    const compactions = await query<{
      id: string;
      chunk_index: number;
      kind: string;
      content: string;
      has_model_summary: boolean;
      created_at: string;
      event_at: string | null;
      source_session_id: string;
      source_session_nickname: string | null;
    }>(
      identityScope
        ? `SELECT sc.id,
                  COALESCE(sc.source_chunk_index, sc.chunk_index) AS chunk_index,
                  sc.kind,
                  COALESCE(cs.content, sc.content) AS content,
                  cs.content IS NOT NULL AS has_model_summary,
                  sc.created_at,
                  sc.event_at,
                  src.id AS source_session_id,
                  src.nickname AS source_session_nickname
             FROM session_compactions sc
             LEFT JOIN session_compaction_summaries cs
               ON cs.session_id = sc.session_id AND cs.event_at = sc.event_at
             JOIN sessions src ON src.id = COALESCE(sc.source_session_id, sc.session_id)
            WHERE (sc.identity_id = $1 OR (sc.identity_id IS NULL AND sc.session_id = ANY($2::text[])))
            ORDER BY src.created_at DESC, COALESCE(sc.source_chunk_index, sc.chunk_index) DESC`
        : `SELECT sc.id,
                  COALESCE(sc.source_chunk_index, sc.chunk_index) AS chunk_index,
                  sc.kind,
                  COALESCE(cs.content, sc.content) AS content,
                  cs.content IS NOT NULL AS has_model_summary,
                  sc.created_at,
                  sc.event_at,
                  src.id AS source_session_id,
                  src.nickname AS source_session_nickname
             FROM session_compactions sc
             LEFT JOIN session_compaction_summaries cs
               ON cs.session_id = sc.session_id AND cs.event_at = sc.event_at
             JOIN sessions src ON src.id = COALESCE(sc.source_session_id, sc.session_id)
            WHERE sc.session_id = $1
            ORDER BY COALESCE(sc.source_chunk_index, sc.chunk_index) DESC`,
      identityScope ? [identityScope.identity.id, identityMemberIds] : [session.id]
    );

    return { identity: formatIdentityScope(identityScope), compactions };
  });

  /** Save a resumed Codex model's account of one exact compaction event. */
  fastify.put('/:id/compactions/:eventAt/summary', async (
    request: FastifyRequest<{ Params: { id: string; eventAt: string }; Body: { content?: string } }>,
    reply: FastifyReply
  ) => {
    const content = request.body?.content?.trim();
    if (!content || content.length > 50_000) {
      return reply.status(400).send({ error: 'content must be 1–50000 characters' });
    }
    // This local API has no authentication. The header guards against accidental
    // cross-session writes, but a direct local HTTP caller can forge it.
    const callerSessionId = request.headers['x-khef-caller-session-id'];
    if (callerSessionId !== request.params.id) {
      return reply.status(403).send({ error: 'Caller session does not match target session' });
    }
    const eventAt = new Date(request.params.eventAt);
    if (!Number.isFinite(eventAt.getTime()) || !/^\d{4}-\d{2}-\d{2}T/.test(request.params.eventAt)) {
      return reply.status(400).send({ error: 'eventAt must be an ISO timestamp' });
    }

    const session = await querySingle<{ id: string; file_path: string; assistant_handle: string }>(
      `SELECT s.id, s.file_path, a.handle AS assistant_handle
         FROM sessions s JOIN assistants a ON a.id = s.assistant_id
        WHERE s.id = $1`,
      [request.params.id]
    );
    if (!session) return reply.status(404).send({ error: 'Session not found' });
    if (session.assistant_handle !== 'codex-cli') {
      return reply.status(400).send({ error: 'Only Codex compactions accept model summaries' });
    }

    // Post-compaction instructions can run before the ordinary session watcher.
    if (session.file_path && fs.existsSync(session.file_path)) {
      await syncOneSessionFile(session.file_path, await loadSessionProjectMap());
    }

    const event = await querySingle<{ event_at: string }>(
      `SELECT event_at FROM session_compactions
        WHERE session_id = $1 AND kind = 'context_compaction' AND event_at = $2`,
      [session.id, eventAt.toISOString()]
    );
    if (!event) return reply.status(409).send({ error: 'This compaction event is not synced yet; retry after session sync' });

    await query(
      `INSERT INTO session_compaction_summaries (session_id, event_at, content)
       VALUES ($1, $2, $3)
       ON CONFLICT (session_id, event_at) DO UPDATE SET
         content = EXCLUDED.content, updated_at = NOW()`,
      [session.id, event.event_at, content]
    );
    reconcileSessionDocsInBackground(session.id);
    return { session_id: session.id, event_at: event.event_at, content };
  });

  /**
   * DELETE /api/sessions/:id/compactions/:compactionId - Delete one recorded
   * compaction/continuation event for a session.
   */
  fastify.delete('/:id/compactions/:compactionId', async (
    request: FastifyRequest<{ Params: { id: string; compactionId: string } }>,
    reply: FastifyReply
  ) => {
    const { id, compactionId } = request.params;

    const session = await querySingle<{ id: string }>(
      'SELECT id FROM sessions WHERE id = $1',
      [id]
    );
    if (!session) return reply.status(404).send({ error: 'Session not found' });

    const deleted = await query<{ id: string }>(
      `WITH deleted AS (
         DELETE FROM session_compactions WHERE id = $1 AND session_id = $2 RETURNING id, event_at
       ), removed_summary AS (
         DELETE FROM session_compaction_summaries cs USING deleted d
          WHERE cs.session_id = $2 AND cs.event_at = d.event_at
          RETURNING cs.event_at
       ) SELECT id FROM deleted`,
      [compactionId, session.id]
    );
    if (deleted.length === 0) {
      return reply.status(404).send({ error: 'Compaction not found' });
    }

    reconcileSessionDocsInBackground(session.id);

    return reply.status(204).send();
  });

  /**
   * GET /api/sessions/:id/live-memory - Current phys_footprint for the session's PID.
   * Returns 404 if session not found. Returns { pid: null } if the session has no PID.
   * Returns { pid, memory_bytes: null } if vmmap fails (process exited, no permission).
   */
  fastify.get('/:id/live-memory', async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply
  ) => {
    const { id } = request.params;

    let session = await querySingle<{ pid: number | null; status: string | null }>(
      'SELECT pid, status FROM sessions WHERE id = $1',
      [id]
    );
    if (!session) {
      session = await querySingle<{ pid: number | null; status: string | null }>(
        'SELECT pid, status FROM sessions WHERE id = $1',
        [id]
      );
    }
    if (!session) return reply.status(404).send({ error: 'Session not found' });

    if (session.pid == null) {
      return { pid: null, memory_bytes: null, memory_human: null };
    }

    const bytes = await getPhysFootprint(session.pid);
    return {
      pid: session.pid,
      memory_bytes: bytes,
      memory_human: bytes != null ? formatMemoryBytes(bytes) : null,
    };
  });

  /**
   * GET /api/sessions/:id/summary - Get session summary + job status
   */
  fastify.get('/:id/summary', async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply
  ) => {
    const { id } = request.params;

    // Find session by DB id, file-based id, or snapshot UUID. Pulls
    // the full identity row in one query so the response can echo back
    // id / nickname / project / assistant — the historian agent and
    // /rem-summary skill rely on these being in the tool result, not on a
    // second round trip.
    const sessionMetaSql = `
      SELECT s.id, s.nickname,
             p.handle as project_handle, p.name as project_name,
             a.handle as assistant_handle
      FROM sessions s
      JOIN assistants a ON a.id = s.assistant_id
      LEFT JOIN projects p ON p.id = s.project_id
    `;
    type SessionMetaRow = {
      id: string;
      nickname: string | null;
      project_handle: string | null;
      project_name: string | null;
      assistant_handle: string;
    };

    let requestedSnapshotId: string | null = null;

    let session = await querySingle<SessionMetaRow>(
      `${sessionMetaSql} WHERE s.id = $1`,
      [id]
    );
    if (!session) {
      session = await querySingle<SessionMetaRow>(
        `${sessionMetaSql} WHERE s.id = $1`,
        [id]
      );
    }
    if (!session) {
      // Try resolving via snapshot UUID — snapshot's session_id points to sessions.id
      session = await querySingle<SessionMetaRow>(
        `${sessionMetaSql} WHERE s.id = (SELECT session_id FROM session_summary_snapshots WHERE id = $1)`,
        [id]
      );
      if (session) requestedSnapshotId = id;
    }
    if (!session) {
      return reply.status(404).send({ error: 'Session not found' });
    }
    const identityScope = await getSessionIdentityScopeForSession(session.id);
    const identityMemberIds = identityScope?.members.map((member) => member.session_id) ?? [session.id];

    // Check for existing summary (snapshot pattern) — include assistant_handle.
    // `chunk_count` is the gather-time chunk boundary the current summary
    // covered (Phase 0); it lets the UI project how many new chunks an
    // incremental "Catch up" would consume (total_chunks − chunk_count).
    type CurrentSummaryRow = {
      snapshot_id: string;
      content: string;
      assistant_handle: string;
      snapshot_created_at: string;
      updated_at: string;
      chunk_count: number | null;
      source_session_id: string | null;
      source_session_nickname: string | null;
    };
    let summary: CurrentSummaryRow | null = null;
    if (identityScope) {
      summary = await querySingle<CurrentSummaryRow>(
        `SELECT sis.current_snapshot_id as snapshot_id, sss.content,
                COALESCE(sss.assistant_handle, 'unknown') as assistant_handle,
                sss.created_at as snapshot_created_at, sis.updated_at,
                sss.chunk_count,
                COALESCE(sss.source_session_id, sss.session_id) AS source_session_id,
                src.nickname AS source_session_nickname
         FROM session_identity_summaries sis
         JOIN session_summary_snapshots sss ON sss.id = sis.current_snapshot_id
         JOIN sessions src ON src.id = COALESCE(sss.source_session_id, sss.session_id)
         WHERE sis.identity_id = $1
           AND sss.trashed_at IS NULL`,
        [identityScope.identity.id]
      );
      if (!summary) {
        summary = await querySingle<CurrentSummaryRow>(
          `SELECT ss.current_snapshot_id as snapshot_id, sss.content,
                  COALESCE(sss.assistant_handle, 'unknown') as assistant_handle,
                  sss.created_at as snapshot_created_at, ss.updated_at,
                  sss.chunk_count,
                  COALESCE(sss.source_session_id, sss.session_id) AS source_session_id,
                  src.nickname AS source_session_nickname
           FROM session_summaries ss
           JOIN session_summary_snapshots sss ON sss.id = ss.current_snapshot_id
           JOIN sessions src ON src.id = COALESCE(sss.source_session_id, sss.session_id)
           WHERE ss.session_id = ANY($1::text[])
             AND sss.trashed_at IS NULL
           ORDER BY ss.updated_at DESC
           LIMIT 1`,
          [identityMemberIds]
        );
      }
    } else {
      summary = await querySingle<CurrentSummaryRow>(
        `SELECT ss.current_snapshot_id as snapshot_id, sss.content,
                COALESCE(sss.assistant_handle, 'unknown') as assistant_handle,
                sss.created_at as snapshot_created_at, ss.updated_at,
                sss.chunk_count,
                COALESCE(sss.source_session_id, sss.session_id) AS source_session_id,
                src.nickname AS source_session_nickname
         FROM session_summaries ss
         JOIN session_summary_snapshots sss ON sss.id = ss.current_snapshot_id
         JOIN sessions src ON src.id = COALESCE(sss.source_session_id, sss.session_id)
         WHERE ss.session_id = $1`,
        [session.id]
      );
    }

    // An explicit snapshot UUID must return that snapshot, even if another
    // summary became current while the caller was compacting its context.
    if (requestedSnapshotId) {
      summary = await querySingle<CurrentSummaryRow>(
        `SELECT sss.id AS snapshot_id, sss.content, COALESCE(sss.assistant_handle, 'unknown') AS assistant_handle,
                  sss.created_at AS snapshot_created_at, sss.created_at AS updated_at,
                  sss.chunk_count,
                  COALESCE(sss.source_session_id, sss.session_id) AS source_session_id,
                  src.nickname AS source_session_nickname
           FROM session_summary_snapshots sss
           JOIN sessions src ON src.id = COALESCE(sss.source_session_id, sss.session_id)
           WHERE sss.id = $1 AND sss.trashed_at IS NULL`,
        [requestedSnapshotId],
      );
      if (!summary) return reply.status(404).send({ error: 'Snapshot not found' });
    }

    // Batch projection for the summarize controls. The session_summary
    // map_reduce step turns the gathered transcript into LLM calls: one
    // single-pass call when the transcript is at/under the threshold, else
    // ceil(transcript_chars / chunk_size) batch calls plus one synthesis call.
    // We estimate transcript size from the character sum of the chunks each
    // mode would gather (full = all chunks; incremental = chunks past the
    // current summary's boundary). The split is on \n\n boundaries at run time,
    // so the real count can differ by ±1 — this is a pre-launch estimate.
    //
    // Keep these in sync with the session-summary definition config
    // (apps/api/db/seed/definitions/session-summary.md) and splitIntoBatches /
    // BATCH_CHAR_LIMIT in kdag-executor.ts.
    const SUMMARY_THRESHOLD_CHARS = 100_000;
    const SUMMARY_CHUNK_SIZE_CHARS = 50_000;
    const estimateBatches = (chars: number): number => {
      if (chars <= 0) return 0;
      if (chars <= SUMMARY_THRESHOLD_CHARS) return 1; // single-pass, no synthesis
      return Math.ceil(chars / SUMMARY_CHUNK_SIZE_CHARS);
    };

    const summaryChunkCount = summary?.chunk_count ?? null;
    const summaryChunkOffset =
      summaryChunkCount !== null && summary?.source_session_id === session.id
        ? summaryChunkCount
        : 0;
    const charSums = await querySingle<{ total_chars: string; new_chars: string }>(
      `SELECT
         COALESCE(SUM(length(content)), 0)::text AS total_chars,
         COALESCE(SUM(length(content)) FILTER (WHERE chunk_index >= $2), 0)::text AS new_chars
       FROM session_chunks WHERE session_id = $1`,
      [session.id, summaryChunkOffset]
    );
    const totalChars = charSums ? parseInt(charSums.total_chars, 10) : 0;
    const newChars = charSums ? parseInt(charSums.new_chars, 10) : 0;
    const totalBatches = estimateBatches(totalChars);
    const newBatches = summary ? estimateBatches(newChars) : totalBatches;

    // Fetch all snapshots (lightweight — no full content). Each snapshot
    // carries:
    //   - `consolidated`: true when the snapshot's job ran the
    //     `consolidate-session-summaries` definition (durable fact via the
    //     snapshot's captured definition_key, not a JOIN against soft-deleted source rows).
    //   - `coverage_earliest` / `coverage_latest`: parsed from the first line
    //     of the snapshot's content, which the summarize / consolidate
    //     prompts emit in the shape `Session coverage: <ISO> – <ISO>`.
    //     Pull only the first 200 chars of content so the parser has enough
    //     to find the line without shipping the full body over the wire.
    //
    // The previous LEFT JOIN LATERAL against rows pointing back via
    // consolidated_into_snapshot_id is gone because that view decayed as
    // soft-deleted sources were Empty-Trashed or permanent-deleted; the
    // backfill migration 20260601140851 prepended the coverage line on
    // existing consolidated snapshots so the new path works for legacy rows
    // too.
    let snapshots = await query<{
      id: string;
      assistant_handle: string;
      created_at: string;
      content_head: string;
      definition_key: string | null;
      source_session_id: string;
      source_session_nickname: string | null;
    }>(
      identityScope
        ? `SELECT sss.id, COALESCE(sss.assistant_handle, 'unknown') as assistant_handle, sss.created_at,
                  substring(sss.content from 1 for 200) AS content_head,
                  sss.definition_key AS definition_key,
                  src.id AS source_session_id,
                  src.nickname AS source_session_nickname
             FROM session_summary_snapshots sss
             JOIN sessions src ON src.id = COALESCE(sss.source_session_id, sss.session_id)
            WHERE (sss.identity_id = $1 OR (sss.identity_id IS NULL AND sss.session_id = ANY($2::text[])))
              AND sss.trashed_at IS NULL
            ORDER BY sss.created_at DESC`
        : `SELECT sss.id, COALESCE(sss.assistant_handle, 'unknown') as assistant_handle, sss.created_at,
                  substring(sss.content from 1 for 200) AS content_head,
                  sss.definition_key AS definition_key,
                  src.id AS source_session_id,
                  src.nickname AS source_session_nickname
             FROM session_summary_snapshots sss
             JOIN sessions src ON src.id = COALESCE(sss.source_session_id, sss.session_id)
            WHERE sss.session_id = $1
              AND sss.trashed_at IS NULL
            ORDER BY sss.created_at DESC`,
      identityScope ? [identityScope.identity.id, identityMemberIds] : [session.id]
    );

    const snapshotsWithProvenance = snapshots.map(s => {
      const coverage = parseCoverageLine(s.content_head);
      return {
        id: s.id,
        assistant_handle: s.assistant_handle,
        created_at: s.created_at,
        source_session_id: s.source_session_id,
        source_session_nickname: s.source_session_nickname,
        consolidated: s.definition_key === 'consolidate-session-summaries',
        coverage_earliest: coverage.earliest,
        coverage_latest: coverage.latest,
      };
    });

    // Get the latest JOB targeting this session, then its latest run (if any).
    // Anchoring on the job (not the run) avoids a race where runKdagJob returns
    // 202 before executeJob has inserted the new run — if we sorted runs directly,
    // we'd surface the previous job's stale run + step_progress.
    const latestRun = await querySingle<{
      run_id: string | null;
      job_id: string;
      status: string;
      error: string | null;
      created_at: string;
      duration_ms: number | null;
    }>(
      `SELECT jr.id as run_id,
              j.id as job_id,
              COALESCE(jr.status, 'pending') as status,
              jr.error,
              COALESCE(jr.created_at, j.created_at) as created_at,
              jr.duration_ms
       FROM kdag.jobs j
       JOIN kdag.job_types jt ON jt.id = j.job_type_id
       JOIN kdag.job_inputs ji ON ji.job_id = j.id
       JOIN kdag.input_types it ON it.id = ji.input_type_id
       LEFT JOIN LATERAL (
         SELECT id, status, error, created_at, duration_ms
         FROM kdag.job_runs
         WHERE job_id = j.id
         ORDER BY created_at DESC
         LIMIT 1
       ) jr ON true
       WHERE jt.key = 'session_summary'
         AND it.key = 'transcript'
         AND ji.ref_type = 'session'
         AND ji.ref_id = ANY($1::text[])
       ORDER BY j.created_at DESC
       LIMIT 1`,
      [identityMemberIds]
    );

    // Get step progress if run has steps
    let stepProgress: { total: number; completed: number } | null = null;
    if (latestRun?.run_id) {
      const progress = await querySingle<{ total: string; completed: string }>(
        `SELECT
           COUNT(*) as total,
           COUNT(*) FILTER (WHERE status = 'completed') as completed
         FROM kdag.job_steps WHERE job_run_id = $1`,
        [latestRun.run_id]
      );
      const total = parseInt(progress?.total ?? '0', 10);
      if (total > 0) {
        stepProgress = {
          total,
          completed: parseInt(progress?.completed ?? '0', 10),
        };
      }
    }

    if (!summary && !latestRun) {
      return reply.status(404).send({ error: 'No summary found for this session' });
    }

    return {
      session: {
        id: session.id,
        nickname: session.nickname,
        project_handle: session.project_handle,
        project_name: session.project_name,
        assistant_handle: session.assistant_handle,
      },
      identity: formatIdentityScope(identityScope),
      summary: summary ? {
        id: summary.snapshot_id,
        content: summary.content,
        assistant_handle: summary.assistant_handle,
        created_at: summary.snapshot_created_at,
        updated_at: summary.updated_at,
        source_session_id: summary.source_session_id,
        source_session_nickname: summary.source_session_nickname,
      } : null,
      snapshots: snapshotsWithProvenance,
      // Always expose the newest summary job. Besides driving active polling
      // and retries, this gives the session page a durable route into Kdag for
      // inspecting the latest attempt even when it produced no snapshot.
      job: latestRun ? {
        id: latestRun.job_id,
        run_id: latestRun.run_id,
        status: latestRun.status,
        error: latestRun.error,
        duration_ms: latestRun.duration_ms,
        created_at: latestRun.created_at,
        step_progress: stepProgress,
      } : null,
      // Batch projection for the summarize controls: estimated LLM calls each
      // mode would run if launched now (map_reduce batches; 1 = single-pass).
      //   - total: a full summarize over the whole transcript
      //   - new: a Catch up over content past the current summary's boundary
      //          (equals total when there is no summary yet)
      // Estimate only — the run-time \n\n split can differ by ±1.
      batches: {
        total: totalBatches,
        new: newBatches,
      },
    };
  });

  /**
   * PATCH /api/sessions/:id/summary - Update summary content
   */
  fastify.patch('/:id/summary', async (
    request: FastifyRequest<{ Params: { id: string }; Body: { content: string } }>,
    reply: FastifyReply
  ) => {
    const { id } = request.params;
    const { content } = request.body || {};

    if (!content || typeof content !== 'string') {
      return reply.status(400).send({ error: 'content is required' });
    }

    // Find session
    const session = await querySingle<{ id: string }>(
      'SELECT id FROM sessions WHERE id = $1',
      [id]
    );
    if (!session) {
      return reply.status(404).send({ error: 'Session not found' });
    }

    // Get current summary pointer
    const summaryRow = await querySingle<{ current_snapshot_id: string }>(
      'SELECT current_snapshot_id FROM session_summaries WHERE session_id = $1',
      [session.id]
    );

    if (!summaryRow) {
      return reply.status(404).send({ error: 'No summary exists for this session' });
    }

    // Update the snapshot content and the summary timestamp
    await query(
      'UPDATE session_summary_snapshots SET content = $1 WHERE id = $2',
      [content, summaryRow.current_snapshot_id]
    );
    const updated = await querySingle<{ updated_at: string }>(
      'UPDATE session_summaries SET updated_at = NOW() WHERE session_id = $1 RETURNING updated_at',
      [session.id]
    );

    reconcileSessionDocsInBackground(session.id);

    return {
      summary: {
        id: summaryRow.current_snapshot_id,
        content,
        updated_at: updated!.updated_at,
      },
    };
  });

  /**
   * PATCH /api/sessions/:id/summary/snapshots/:snapshotId - Update a specific summary snapshot
   */
  fastify.patch('/:id/summary/snapshots/:snapshotId', async (
    request: FastifyRequest<{ Params: { id: string; snapshotId: string }; Body: { content: string } }>,
    reply: FastifyReply
  ) => {
    const { id, snapshotId } = request.params;
    const { content } = request.body || {};

    if (!content || typeof content !== 'string') {
      return reply.status(400).send({ error: 'content is required' });
    }

    const session = await querySingle<{ id: string }>(
      'SELECT id FROM sessions WHERE id = $1',
      [id]
    );
    if (!session) {
      return reply.status(404).send({ error: 'Session not found' });
    }

    const snapshot = await querySingle<{ id: string }>(
      'SELECT id FROM session_summary_snapshots WHERE id = $1 AND session_id = $2 AND trashed_at IS NULL',
      [snapshotId, session.id]
    );
    if (!snapshot) {
      return reply.status(404).send({ error: 'Snapshot not found' });
    }

    await query(
      'UPDATE session_summary_snapshots SET content = $1 WHERE id = $2',
      [content, snapshotId]
    );

    const current = await querySingle<{ current_snapshot_id: string }>(
      'SELECT current_snapshot_id FROM session_summaries WHERE session_id = $1',
      [session.id]
    );
    let updatedAt: string | null = null;
    if (current?.current_snapshot_id === snapshotId) {
      const updated = await querySingle<{ updated_at: string }>(
        'UPDATE session_summaries SET updated_at = NOW() WHERE session_id = $1 RETURNING updated_at',
        [session.id]
      );
      updatedAt = updated?.updated_at ?? null;
    }

    reconcileSessionDocsInBackground(session.id);

    return {
      snapshot: {
        id: snapshotId,
        content,
        updated_at: updatedAt,
      },
    };
  });

  /**
   * GET /api/sessions/:id/summary/export - Export summary as markdown or slack mrkdwn
   */
  fastify.get('/:id/summary/export', async (
    request: FastifyRequest<{ Params: { id: string }; Querystring: { format?: string; scope?: string } }>,
    reply: FastifyReply
  ) => {
    const { id } = request.params;
    const format = request.query.format || 'markdown';
    const scope = request.query.scope || 'current';

    if (!['markdown', 'slack'].includes(format)) {
      return reply.status(400).send({ error: 'format must be markdown or slack' });
    }
    if (!['current', 'all'].includes(scope)) {
      return reply.status(400).send({ error: 'scope must be current or all' });
    }

    // Resolve the session — one identifier, so this is an existence check.
    const session = await querySingle<{ id: string; name: string | null; session_id: string }>(
      'SELECT name, id, id AS session_id FROM sessions WHERE id = $1',
      [id]
    );
    if (!session) {
      return reply.status(404).send({ error: 'Session not found' });
    }

    if (scope === 'all') {
      // Export all snapshots with their stored generation provenance
      const snapshots = await query<{ content: string; assistant_handle: string; created_at: string }>(
        `SELECT sss.content, COALESCE(sss.assistant_handle, 'unknown') as assistant_handle, sss.created_at
         FROM session_summary_snapshots sss
         WHERE sss.session_id = $1
           AND sss.trashed_at IS NULL
         ORDER BY sss.created_at ASC`,
        [session.session_id]
      );

      if (snapshots.length === 0) {
        return reply.status(404).send({ error: 'No summaries found for this session' });
      }

      const sessionLabel = session.name || session.session_id;
      const parts = snapshots.map((snap, i) => {
        const num = i + 1;
        const date = new Date(snap.created_at).toLocaleString();
        const header = `## Summary #${num} (${snap.assistant_handle}, ${date})`;
        return `${header}\n\n${snap.content}`;
      });

      const combined = `# Session Summaries: ${sessionLabel}\n\n${parts.join('\n\n---\n\n')}`;

      if (format === 'slack') {
        return { text: markdownToSlack(combined) };
      }
      return { text: combined };
    }

    // scope === 'current'
    const snapshot = await querySingle<{ content: string }>(
      `SELECT sss.content
       FROM session_summaries ss
       JOIN session_summary_snapshots sss ON sss.id = ss.current_snapshot_id
       WHERE ss.session_id = $1`,
      [session.session_id]
    );

    if (!snapshot) {
      return reply.status(404).send({ error: 'No summary found for this session' });
    }

    if (format === 'slack') {
      return { text: markdownToSlack(snapshot.content) };
    }
    return { text: snapshot.content };
  });

  /**
   * GET /api/sessions/:id/summary/snapshots/:snapshotId - Get a single snapshot's content
   */
  fastify.get('/:id/summary/snapshots/:snapshotId', async (
    request: FastifyRequest<{ Params: { id: string; snapshotId: string } }>,
    reply: FastifyReply
  ) => {
    const { id, snapshotId } = request.params;

    // Resolve session
    const session = await resolveSessionByIdParam(id);
    if (!session) {
      return reply.status(404).send({ error: 'Session not found' });
    }
    const identityScope = await getSessionIdentityScopeForSession(session.id);
    const identityMemberIds = identityScope?.members.map((member) => member.session_id) ?? [session.id];

    const snapshot = await querySingle<{
      id: string;
      content: string;
      assistant_handle: string;
      created_at: string;
      source_session_id: string;
      source_session_nickname: string | null;
    }>(
      identityScope
        ? `SELECT sss.id,
                  sss.content,
                  COALESCE(sss.assistant_handle, 'unknown') as assistant_handle,
                  sss.created_at,
                  src.id AS source_session_id,
                  src.nickname AS source_session_nickname
             FROM session_summary_snapshots sss
             JOIN sessions src ON src.id = COALESCE(sss.source_session_id, sss.session_id)
            WHERE sss.id = $1
              AND (sss.identity_id = $2 OR (sss.identity_id IS NULL AND sss.session_id = ANY($3::text[])))
              AND sss.trashed_at IS NULL`
        : `SELECT sss.id,
                  sss.content,
                  COALESCE(sss.assistant_handle, 'unknown') as assistant_handle,
                  sss.created_at,
                  src.id AS source_session_id,
                  src.nickname AS source_session_nickname
             FROM session_summary_snapshots sss
             JOIN sessions src ON src.id = COALESCE(sss.source_session_id, sss.session_id)
            WHERE sss.id = $1 AND sss.session_id = $2 AND sss.trashed_at IS NULL`,
      identityScope ? [snapshotId, identityScope.identity.id, identityMemberIds] : [snapshotId, session.id]
    );

    if (!snapshot) {
      return reply.status(404).send({ error: 'Snapshot not found' });
    }

    return {
      snapshot: {
        id: snapshot.id,
        content: snapshot.content,
        assistant_handle: snapshot.assistant_handle,
        created_at: snapshot.created_at,
        source_session_id: snapshot.source_session_id,
        source_session_nickname: snapshot.source_session_nickname,
      },
    };
  });

  /**
   * DELETE /api/sessions/:id/summary/snapshots/:snapshotId - Soft-delete a single snapshot.
   * Sets trashed_at + trashed_reason='user-deleted'; the row stays in the DB and
   * surfaces on the Deleted tab where it can be restored or permanently deleted.
   * If it's the current snapshot, repoints session_summaries.current_snapshot_id
   * to the next live (non-trashed) snapshot; if none remain, deletes the
   * session_summaries row (the snapshot itself stays soft-deleted).
   */
  fastify.delete('/:id/summary/snapshots/:snapshotId', async (
    request: FastifyRequest<{ Params: { id: string; snapshotId: string } }>,
    reply: FastifyReply
  ) => {
    const { id, snapshotId } = request.params;

    const session = await querySingle<{ id: string }>(
      'SELECT id FROM sessions WHERE id = $1',
      [id]
    );
    if (!session) {
      return reply.status(404).send({ error: 'Session not found' });
    }

    const snapshot = await querySingle<{ id: string }>(
      'SELECT id FROM session_summary_snapshots WHERE id = $1 AND session_id = $2 AND trashed_at IS NULL',
      [snapshotId, session.id]
    );
    if (!snapshot) {
      return reply.status(404).send({ error: 'Snapshot not found' });
    }

    const summaryPtr = await querySingle<{ current_snapshot_id: string }>(
      'SELECT current_snapshot_id FROM session_summaries WHERE session_id = $1',
      [session.id]
    );
    const isCurrent = summaryPtr?.current_snapshot_id === snapshotId;

    const client = await getClient();
    try {
      await client.query('BEGIN');

      if (isCurrent) {
        const next = await client.query<{ id: string }>(
          `SELECT id FROM session_summary_snapshots
           WHERE session_id = $1 AND id != $2 AND trashed_at IS NULL
           ORDER BY created_at DESC
           LIMIT 1`,
          [session.id, snapshotId]
        );

        if (next.rows.length > 0) {
          // Repoint current to next live snapshot, then soft-delete this one.
          await client.query(
            'UPDATE session_summaries SET current_snapshot_id = $1, updated_at = NOW() WHERE session_id = $2',
            [next.rows[0].id, session.id]
          );
        } else {
          // No remaining live snapshots — drop the session_summaries pointer first
          // (FK references current_snapshot_id, but the snapshot row stays).
          await client.query(
            'DELETE FROM session_summaries WHERE session_id = $1',
            [session.id]
          );
        }
      }

      await client.query(
        `UPDATE session_summary_snapshots
            SET trashed_at = NOW(),
                trashed_reason = 'user-deleted'
          WHERE id = $1`,
        [snapshotId]
      );

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    reconcileSessionDocsInBackground(session.id);

    return reply.status(204).send();
  });

  /**
   * DELETE /api/sessions/:id/summary - Soft-delete all live summaries for a session.
   * Rows stay in the DB and surface on the Deleted tab; permanent deletion is a
   * separate explicit action.
   */
  fastify.delete('/:id/summary', async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply
  ) => {
    const { id } = request.params;

    const session = await querySingle<{ id: string }>(
      'SELECT id FROM sessions WHERE id = $1',
      [id]
    );
    if (!session) {
      return reply.status(404).send({ error: 'Session not found' });
    }

    const client = await getClient();
    try {
      await client.query('BEGIN');

      // Drop the session_summaries pointer first since it FKs into snapshots.
      // The snapshot rows themselves stay (soft-deleted) — the pointer goes
      // away because there is no live snapshot left to point at.
      await client.query(
        'DELETE FROM session_summaries WHERE session_id = $1',
        [session.id]
      );

      await client.query(
        `UPDATE session_summary_snapshots
            SET trashed_at = NOW(),
                trashed_reason = 'user-deleted'
          WHERE session_id = $1
            AND trashed_at IS NULL`,
        [session.id]
      );

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    reconcileSessionDocsInBackground(session.id);

    return reply.status(204).send();
  });

  /**
   * GET /api/sessions/:id/summary/trash - List soft-deleted summary snapshots
   * for a session (the "Deleted" tab on the session Summaries page).
   * Ordered trashed_at DESC.
   */
  fastify.get('/:id/summary/trash', async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply
  ) => {
    const { id } = request.params;

    const session = await querySingle<{ id: string }>(
      'SELECT id FROM sessions WHERE id = $1',
      [id]
    );
    if (!session) {
      return reply.status(404).send({ error: 'Session not found' });
    }

    const trash = await query<{
      id: string;
      content: string;
      assistant_handle: string | null;
      created_at: string;
      trashed_at: string;
      trashed_reason: string;
      consolidated_into_snapshot_id: string | null;
    }>(
      `SELECT sss.id, sss.content, COALESCE(sss.assistant_handle, 'unknown') as assistant_handle, sss.created_at,
              sss.trashed_at, sss.trashed_reason, sss.consolidated_into_snapshot_id
         FROM session_summary_snapshots sss
        WHERE sss.session_id = $1
          AND sss.trashed_at IS NOT NULL
        ORDER BY sss.trashed_at DESC`,
      [session.id]
    );

    return { trash };
  });

  /**
   * POST /api/sessions/:id/summary/snapshots/:snapshotId/restore - Restore a
   * soft-deleted snapshot. Clears trashed_at / trashed_reason; leaves
   * consolidated_into_snapshot_id untouched so the provenance link is preserved
   * (the consolidated snapshot it was merged into can coexist).
   *
   * If the session has no live current snapshot after restore, points
   * session_summaries.current_snapshot_id at the restored row.
   */
  fastify.post('/:id/summary/snapshots/:snapshotId/restore', async (
    request: FastifyRequest<{ Params: { id: string; snapshotId: string } }>,
    reply: FastifyReply
  ) => {
    const { id, snapshotId } = request.params;

    const session = await querySingle<{ id: string }>(
      'SELECT id FROM sessions WHERE id = $1',
      [id]
    );
    if (!session) {
      return reply.status(404).send({ error: 'Session not found' });
    }

    const snapshot = await querySingle<{ id: string; job_run_id: string | null }>(
      `SELECT id, job_run_id FROM session_summary_snapshots
        WHERE id = $1 AND session_id = $2 AND trashed_at IS NOT NULL`,
      [snapshotId, session.id]
    );
    if (!snapshot) {
      return reply.status(404).send({ error: 'Trashed snapshot not found' });
    }

    const client = await getClient();
    try {
      await client.query('BEGIN');

      await client.query(
        `UPDATE session_summary_snapshots
            SET trashed_at = NULL,
                trashed_reason = NULL
          WHERE id = $1`,
        [snapshotId]
      );

      const summaryPtr = await client.query<{ session_id: string }>(
        'SELECT session_id FROM session_summaries WHERE session_id = $1',
        [session.id]
      );

      if (summaryPtr.rows.length === 0) {
        await client.query(
          'INSERT INTO session_summaries (session_id, current_snapshot_id, updated_at) VALUES ($1, $2, NOW())',
          [session.id, snapshotId]
        );
      }

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    reconcileSessionDocsInBackground(session.id);

    return { restored: true, snapshot_id: snapshotId };
  });

  /**
   * DELETE /api/sessions/:id/summary/snapshots/:snapshotId/permanent -
   * Permanently delete a soft-deleted snapshot. The only code path that issues
   * a real DELETE FROM session_summary_snapshots. Only callable from the
   * Deleted tab (snapshot must already be soft-deleted).
   */
  fastify.delete('/:id/summary/snapshots/:snapshotId/permanent', async (
    request: FastifyRequest<{ Params: { id: string; snapshotId: string } }>,
    reply: FastifyReply
  ) => {
    const { id, snapshotId } = request.params;

    const session = await querySingle<{ id: string }>(
      'SELECT id FROM sessions WHERE id = $1',
      [id]
    );
    if (!session) {
      return reply.status(404).send({ error: 'Session not found' });
    }

    const snapshot = await querySingle<{ id: string }>(
      `SELECT id FROM session_summary_snapshots
        WHERE id = $1 AND session_id = $2 AND trashed_at IS NOT NULL`,
      [snapshotId, session.id]
    );
    if (!snapshot) {
      return reply.status(404).send({ error: 'Trashed snapshot not found (permanent-delete only works on soft-deleted rows)' });
    }

    await query(
      'DELETE FROM session_summary_snapshots WHERE id = $1',
      [snapshotId]
    );

    reconcileSessionDocsInBackground(session.id);

    return reply.status(204).send();
  });

  /**
   * DELETE /api/sessions/:id/summary/trash - Empty Trash: permanently delete
   * every soft-deleted snapshot for this session.
   */
  fastify.delete('/:id/summary/trash', async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply
  ) => {
    const { id } = request.params;

    const session = await querySingle<{ id: string }>(
      'SELECT id FROM sessions WHERE id = $1',
      [id]
    );
    if (!session) {
      return reply.status(404).send({ error: 'Session not found' });
    }

    const result = await query<{ id: string }>(
      `DELETE FROM session_summary_snapshots
        WHERE session_id = $1
          AND trashed_at IS NOT NULL
        RETURNING id`,
      [session.id]
    );

    reconcileSessionDocsInBackground(session.id);

    return { deleted_count: result.length };
  });

  /** Sync one known session file so a visible page can recover missed watcher events. */
  fastify.post('/:id/sync', async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply
  ) => {
    if (!isUuid(request.params.id)) {
      return reply.status(400).send({ error: 'Invalid session ID' });
    }
    const session = await querySingle<{ file_path: string }>(
      'SELECT file_path FROM sessions WHERE id = $1',
      [request.params.id]
    );
    if (!session) return reply.status(404).send({ error: 'Session not found' });
    if (!session.file_path || !fs.existsSync(session.file_path)) {
      return reply.status(404).send({ error: 'Session file not found' });
    }
    const result = await syncOneSessionFile(session.file_path, await loadSessionProjectMap());
    if (!result || result.sessionId !== request.params.id) {
      return reply.status(400).send({ error: 'Session file does not match session' });
    }
    return result;
  });

  /** POST /api/sessions/sync - Trigger manual sync. */
  fastify.post('/sync', async (
    request: FastifyRequest<{ Querystring: { force?: string; assistant?: string; modified_since?: string } }>,
    reply: FastifyReply
  ) => {
    const force = request.query.force === 'true';
    const assistant = request.query.assistant?.trim();
    let modifiedSince: Date | undefined;
    try {
      modifiedSince = parseModifiedSince(request.query.modified_since);
    } catch (error) {
      return reply.status(400).send({ error: error instanceof Error ? error.message : 'Invalid modified_since' });
    }
    const result = await triggerSessionSync({ force, assistant, modifiedSince });
    return result;
  });

  /**
   * GET /api/sessions/sync/status - Get sync status
   */
  fastify.get('/sync/status', async () => {
    return getSessionSyncStatus();
  });

  /**
   * GET /api/sessions/most-recent-by-nickname/:nickname
   *
   * Returns the single best session that holds the given nickname. Live
   * sessions (`ended_at IS NULL`) always win over ended sessions, regardless
   * of `started_at` — when you ask for "lotti", you almost always mean the
   * live one. Within each bucket (live / ended), the most recently started
   * session wins. Used by the `get_session_summary` MCP tool to resolve a
   * nickname argument to a session DB id.
   *
   * 404 if no session matches.
   */
  fastify.get('/most-recent-by-nickname/:nickname', async (
    request: FastifyRequest<{ Params: { nickname: string } }>,
    reply: FastifyReply
  ) => {
    const normalizedNickname = request.params.nickname.toLowerCase().trim();

    const session = await querySingle<{
      id: string;
      nickname: string | null;
      project_handle: string | null;
      project_name: string | null;
      assistant_handle: string;
      message_count: number | null;
      started_at: string | null;
      ended_at: string | null;
    }>(
      `SELECT s.id, s.nickname,
              p.handle as project_handle, p.name as project_name,
              a.handle as assistant_handle,
              s.message_count, s.started_at, s.ended_at
       FROM sessions s
       JOIN assistants a ON a.id = s.assistant_id
       LEFT JOIN projects p ON p.id = s.project_id
       WHERE s.nickname = $1
       ORDER BY (s.ended_at IS NULL) DESC, s.started_at DESC NULLS LAST
       LIMIT 1`,
      [normalizedNickname]
    );

    if (!session) {
      return reply.status(404).send({ error: 'No session found with this nickname' });
    }

    return { session };
  });

  /**
   * POST /api/sessions/grep - Raw JSONL grep across session transcripts on disk.
   *
   * Bypasses the indexed session_chunks table to search the full session JSONL content
   * (including tool_result blocks that are normally stripped at index time). Requires at
   * least one scope filter: session_id, nickname, or project_dir.
   */
  fastify.post('/grep', async (
    request: FastifyRequest<{ Body: GrepOptions }>,
    reply: FastifyReply
  ) => {
    const body = request.body ?? ({} as GrepOptions);
    if (!body.pattern || typeof body.pattern !== 'string' || !body.pattern.trim()) {
      return reply.code(400).send({ error: 'pattern is required' });
    }
    try {
      const result = await grepSessions(body);
      return result;
    } catch (err: any) {
      const msg = err?.message || 'grep failed';
      const code = msg.startsWith('Session not found') || msg.startsWith('No on-disk') || msg.startsWith('Project directory') || msg.includes('No session files')
        ? 404
        : 400;
      return reply.code(code).send({ error: msg });
    }
  });
}
/** Parse the API's explicit RFC 3339 mtime cutoff without Date's permissive coercions. */
export function parseModifiedSince(value?: string): Date | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;

  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](\d{2}):(\d{2}))$/.exec(trimmed);
  if (!match) throw new Error('modified_since must be an RFC 3339 date-time');

  const [, yearText, monthText, dayText, hourText, minuteText, secondText, offsetHourText, offsetMinuteText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  const offsetHour = Number(offsetHourText ?? 0);
  const offsetMinute = Number(offsetMinuteText ?? 0);
  const daysInMonth = month >= 1 && month <= 12
    ? new Date(Date.UTC(year, month, 0)).getUTCDate()
    : 0;

  if (
    day < 1 || day > daysInMonth
    || hour > 23 || minute > 59 || second > 59
    || offsetHour > 23 || offsetMinute > 59
  ) {
    throw new Error('modified_since must be a valid RFC 3339 date-time');
  }

  const parsed = new Date(trimmed);
  if (!Number.isFinite(parsed.getTime())) {
    throw new Error('modified_since must be a valid RFC 3339 date-time');
  }
  return parsed;
}
