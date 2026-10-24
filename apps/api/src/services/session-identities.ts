import { PoolClient } from 'pg';
import { getClient, query, querySingle } from '../db/client';

const RESERVED_IDENTITY_NAMES = new Set(['me', 'all']);
const IDENTITY_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,99}$/;

export interface SessionIdentityRow {
  id: string;
  name: string;
  normalized_name: string;
  current_session_id: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface SessionIdentityMemberRow {
  identity_id: string;
  session_id: string;
  nickname: string | null;
  status: string | null;
  file_path: string;
  joined_at: Date;
  is_current: boolean;
}

export interface SessionIdentityScope {
  identity: SessionIdentityRow;
  members: SessionIdentityMemberRow[];
}

export interface SessionIdentityArtifactCounts {
  summaries: number;
  compactions: number;
}

export interface AssumeSessionIdentityResult {
  identity: SessionIdentityRow;
  previous_holder: SessionIdentityMemberRow | null;
  current_holder: SessionIdentityMemberRow | null;
  members: SessionIdentityMemberRow[];
  artifact_counts: SessionIdentityArtifactCounts;
}

export class SessionIdentityValidationError extends Error {
  statusCode = 400;
}

export class SessionIdentityNotFoundError extends Error {
  statusCode = 404;
}

export class ActivePreviousHolderError extends Error {
  statusCode = 409;

  constructor(public previousHolder: SessionIdentityMemberRow) {
    super('Previous identity holder is still active. Re-submit with confirm_active_previous=true to assume anyway.');
  }
}

interface SessionRefRow {
  id: string;
  nickname: string | null;
  status: string | null;
  file_path: string;
}

export function normalizeSessionIdentityName(name: string): string {
  return name.trim().toLowerCase();
}

export function validateSessionIdentityName(name: string): string {
  const normalized = normalizeSessionIdentityName(name);
  if (!normalized) {
    throw new SessionIdentityValidationError('Identity name is required');
  }
  if (RESERVED_IDENTITY_NAMES.has(normalized)) {
    throw new SessionIdentityValidationError(`Identity name "${normalized}" is reserved`);
  }
  if (!IDENTITY_NAME_RE.test(normalized)) {
    throw new SessionIdentityValidationError(
      'Identity name must start with a letter or number and contain only letters, numbers, underscores, or hyphens'
    );
  }
  return normalized;
}

function sessionRefWhere(identifier: string, startParamIndex: number): { where: string; params: string[] } {
  // Sessions have a single identifier now (the file UUID, in sessions.id), so the
  // old "DB uuid OR file UUID" branch is gone. Note the id is not always uuid-shaped —
  // subagent transcripts are `agent-<hex>` — so never cast this parameter to uuid.
  return {
    where: `s.id = $${startParamIndex}`,
    params: [identifier],
  };
}

async function resolveSessionRef(client: PoolClient, identifier: string): Promise<SessionRefRow | null> {
  const ref = sessionRefWhere(identifier, 1);
  const result = await client.query<SessionRefRow>(
    `SELECT s.id, s.nickname, s.status, s.file_path
       FROM sessions s
      WHERE ${ref.where}
      ORDER BY
        CASE WHEN s.status = 'active' THEN 0 ELSE 1 END,
        s.updated_at DESC
      LIMIT 1`,
    ref.params
  );
  return result.rows[0] ?? null;
}

function memberFromSessionRef(identityId: string, session: SessionRefRow, joinedAt: Date, currentSessionId: string | null): SessionIdentityMemberRow {
  return {
    identity_id: identityId,
    session_id: session.id,
    nickname: session.nickname,
    status: session.status,
    file_path: session.file_path,
    joined_at: joinedAt,
    is_current: session.id === currentSessionId,
  };
}

async function getLegacyHolder(client: PoolClient, normalizedName: string, currentSessionDbId: string): Promise<SessionRefRow | null> {
  const result = await client.query<SessionRefRow>(
    `SELECT s.id, s.nickname, s.status, s.file_path
       FROM sessions s
      WHERE LOWER(s.nickname) = $1
        AND s.id <> $2
      ORDER BY
        CASE WHEN s.status = 'active' THEN 0 ELSE 1 END,
        COALESCE(s.last_seen_at, s.updated_at, s.ended_at, s.started_at, s.created_at) DESC
      LIMIT 1`,
    [normalizedName, currentSessionDbId]
  );
  return result.rows[0] ?? null;
}

async function nextHistoricalNickname(client: PoolClient, normalizedName: string): Promise<string> {
  const result = await client.query<{ nickname: string }>(
    `SELECT nickname
       FROM sessions
      WHERE nickname = $1
         OR nickname LIKE $2`,
    [normalizedName, `${normalizedName}~%`]
  );

  const usedGenerations = new Set<number>();
  for (const row of result.rows) {
    const suffix = row.nickname.slice(normalizedName.length + 1);
    if (!row.nickname.startsWith(`${normalizedName}~`)) continue;
    if (!/^\d+$/.test(suffix)) continue;
    usedGenerations.add(parseInt(suffix, 10));
  }

  let generation = 1;
  while (usedGenerations.has(generation)) generation++;
  return `${normalizedName}~${generation}`;
}

async function insertMember(client: PoolClient, identityId: string, sessionId: string): Promise<void> {
  await client.query(
    `INSERT INTO session_identity_members (identity_id, session_id)
     VALUES ($1, $2)
     ON CONFLICT (identity_id, session_id) DO NOTHING`,
    [identityId, sessionId]
  );
}

async function loadMembers(client: PoolClient, identityId: string, currentSessionId: string | null): Promise<SessionIdentityMemberRow[]> {
  const result = await client.query<{
    identity_id: string;
    session_id: string;
    nickname: string | null;
    status: string | null;
    file_path: string;
    joined_at: Date;
  }>(
    `SELECT sim.identity_id,
            s.id AS session_id,
            s.nickname,
            s.status,
            s.file_path,
            sim.joined_at
       FROM session_identity_members sim
       JOIN sessions s ON s.id = sim.session_id
      WHERE sim.identity_id = $1
      ORDER BY sim.joined_at ASC, s.created_at ASC`,
    [identityId]
  );

  return result.rows.map((row) => ({
    ...row,
    is_current: row.session_id === currentSessionId,
  }));
}

async function loadArtifactCounts(client: PoolClient, identityId: string, memberSessionIds: string[]): Promise<SessionIdentityArtifactCounts> {
  const summaryResult = await client.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count
       FROM session_summary_snapshots
      WHERE identity_id = $1
         OR (identity_id IS NULL AND session_id = ANY($2::text[]))`,
    [identityId, memberSessionIds]
  );
  const compactionResult = await client.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count
       FROM session_compactions
      WHERE identity_id = $1
         OR (identity_id IS NULL AND session_id = ANY($2::text[]))`,
    [identityId, memberSessionIds]
  );

  return {
    summaries: parseInt(summaryResult.rows[0]?.count ?? '0', 10),
    compactions: parseInt(compactionResult.rows[0]?.count ?? '0', 10),
  };
}

export async function getSessionIdentityByName(name: string): Promise<AssumeSessionIdentityResult | null> {
  const normalizedName = validateSessionIdentityName(name);
  const client = await getClient();
  try {
    const identity = await client.query<SessionIdentityRow>(
      `SELECT id, name, normalized_name, current_session_id, created_at, updated_at
         FROM session_identities
        WHERE normalized_name = $1`,
      [normalizedName]
    );
    const row = identity.rows[0];
    if (!row) return null;

    const members = await loadMembers(client, row.id, row.current_session_id);
    const currentHolder = members.find((member) => member.is_current) ?? null;
    const artifactCounts = await loadArtifactCounts(client, row.id, members.map((member) => member.session_id));

    return { identity: row, previous_holder: null, current_holder: currentHolder, members, artifact_counts: artifactCounts };
  } finally {
    client.release();
  }
}

export async function getSessionIdentityScopeByName(name: string): Promise<SessionIdentityScope | null> {
  const normalizedName = validateSessionIdentityName(name);
  const identity = await querySingle<SessionIdentityRow>(
    `SELECT id, name, normalized_name, current_session_id, created_at, updated_at
       FROM session_identities
      WHERE normalized_name = $1`,
    [normalizedName]
  );
  if (!identity) return null;

  const members = await query<{
    identity_id: string;
    session_id: string;
    nickname: string | null;
    status: string | null;
    file_path: string;
    joined_at: Date;
  }>(
    `SELECT sim.identity_id,
            s.id AS session_id,
            s.nickname,
            s.status,
            s.file_path,
            sim.joined_at
       FROM session_identity_members sim
       JOIN sessions s ON s.id = sim.session_id
      WHERE sim.identity_id = $1
      ORDER BY sim.joined_at ASC, s.created_at ASC`,
    [identity.id]
  );

  return {
    identity,
    members: members.map((row) => ({
      ...row,
      is_current: row.session_id === identity.current_session_id,
    })),
  };
}

export async function getSessionIdentityScopeForSession(identifier: string): Promise<SessionIdentityScope | null> {
  const ref = sessionRefWhere(identifier, 1);
  const identity = await querySingle<SessionIdentityRow>(
    `SELECT si.id, si.name, si.normalized_name, si.current_session_id, si.created_at, si.updated_at
       FROM sessions s
       JOIN session_identity_members sim ON sim.session_id = s.id
       JOIN session_identities si ON si.id = sim.identity_id
      WHERE ${ref.where}
      ORDER BY CASE WHEN si.current_session_id = s.id THEN 0 ELSE 1 END, si.updated_at DESC
      LIMIT 1`,
    ref.params
  );
  if (!identity) return null;
  return getSessionIdentityScopeByName(identity.normalized_name);
}

export async function getSessionIdentityForSession(identifier: string): Promise<AssumeSessionIdentityResult | null> {
  const scope = await getSessionIdentityScopeForSession(identifier);
  if (!scope) return null;
  return getSessionIdentityByName(scope.identity.normalized_name);
}

export async function assumeSessionIdentity(
  name: string,
  sessionIdentifier: string | undefined,
  opts: { confirmActivePrevious?: boolean } = {}
): Promise<AssumeSessionIdentityResult> {
  const normalizedName = validateSessionIdentityName(name);
  if (!sessionIdentifier) {
    throw new SessionIdentityValidationError('session_id is required');
  }

  const client = await getClient();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [normalizedName]);

    const currentSession = await resolveSessionRef(client, sessionIdentifier);
    if (!currentSession) {
      throw new SessionIdentityNotFoundError('Session not found');
    }

    await client.query(
      `INSERT INTO session_identities (name, normalized_name)
       VALUES ($1, $2)
       ON CONFLICT (normalized_name) DO NOTHING`,
      [normalizedName, normalizedName]
    );

    const identityResult = await client.query<SessionIdentityRow>(
      `SELECT id, name, normalized_name, current_session_id, created_at, updated_at
         FROM session_identities
        WHERE normalized_name = $1
        FOR UPDATE`,
      [normalizedName]
    );
    const identity = identityResult.rows[0];
    if (!identity) {
      throw new SessionIdentityNotFoundError('Identity not found after create');
    }

    if (identity.current_session_id === currentSession.id) {
      await insertMember(client, identity.id, currentSession.id);
      // Repair a stale nickname on retries after a partial or older handoff.
      await client.query(
        `UPDATE sessions SET nickname = $1, updated_at = NOW()
          WHERE id = $2 AND nickname IS DISTINCT FROM $1`,
        [normalizedName, currentSession.id]
      );
      const members = await loadMembers(client, identity.id, identity.current_session_id);
      const artifactCounts = await loadArtifactCounts(client, identity.id, members.map((member) => member.session_id));
      await client.query('COMMIT');
      return {
        identity,
        previous_holder: null,
        current_holder: members.find((member) => member.session_id === currentSession.id) ?? null,
        members,
        artifact_counts: artifactCounts,
      };
    }

    let previousSession: SessionRefRow | null = null;
    if (identity.current_session_id && identity.current_session_id !== currentSession.id) {
      const previousResult = await client.query<SessionRefRow>(
        `SELECT id, nickname, status, file_path
           FROM sessions
          WHERE id = $1`,
        [identity.current_session_id]
      );
      previousSession = previousResult.rows[0] ?? null;
    } else if (!identity.current_session_id) {
      previousSession = await getLegacyHolder(client, normalizedName, currentSession.id);
    }

    const previousMember = previousSession
      ? memberFromSessionRef(identity.id, previousSession, new Date(), identity.current_session_id)
      : null;

    if (
      previousSession &&
      previousSession.id !== currentSession.id &&
      previousSession.status === 'active' &&
      !opts.confirmActivePrevious
    ) {
      throw new ActivePreviousHolderError(previousMember!);
    }

    if (previousSession && previousSession.id !== currentSession.id) {
      await insertMember(client, identity.id, previousSession.id);
    }
    await insertMember(client, identity.id, currentSession.id);

    await client.query(
      `UPDATE session_identities
          SET current_session_id = $1,
              updated_at = NOW()
        WHERE id = $2`,
      [currentSession.id, identity.id]
    );

    if (previousSession && previousSession.id !== currentSession.id) {
      const historicalNickname = await nextHistoricalNickname(client, normalizedName);
      await client.query(
        `UPDATE sessions
            SET nickname = $1,
                updated_at = NOW()
          WHERE id = $2
            AND LOWER(COALESCE(nickname, '')) = $3`,
        [historicalNickname, previousSession.id, normalizedName]
      );
    }

    await client.query(
      `UPDATE sessions
          SET nickname = $1,
              updated_at = NOW()
        WHERE id = $2`,
      [normalizedName, currentSession.id]
    );

    await client.query(
      `INSERT INTO session_identity_events (
         identity_id,
         event_type,
         previous_session_id,
         current_session_id,
         metadata
       )
       VALUES ($1, 'assume', $2, $3, $4::jsonb)`,
      [
        identity.id,
        previousSession?.id ?? null,
        currentSession.id,
        JSON.stringify({ confirm_active_previous: opts.confirmActivePrevious === true }),
      ]
    );

    const updatedIdentityResult = await client.query<SessionIdentityRow>(
      `SELECT id, name, normalized_name, current_session_id, created_at, updated_at
         FROM session_identities
        WHERE id = $1`,
      [identity.id]
    );
    const updatedIdentity = updatedIdentityResult.rows[0];
    const members = await loadMembers(client, identity.id, updatedIdentity.current_session_id);
    const currentHolder = members.find((member) => member.session_id === currentSession.id);
    const artifactCounts = await loadArtifactCounts(client, identity.id, members.map((member) => member.session_id));

    await client.query('COMMIT');

    return {
      identity: updatedIdentity,
      previous_holder: previousSession ? members.find((member) => member.session_id === previousSession!.id) ?? previousMember : null,
      current_holder: currentHolder ?? null,
      members,
      artifact_counts: artifactCounts,
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
