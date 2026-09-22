import { getMemory, getProject, getCollectionById, getSession } from './api'
import type { Memory, Project, SessionDetail } from '../types'
import type { CollectionResultCardData } from '../components/shared'

/**
 * A UUID resolved to whatever entity it identifies. UUIDs are unique per table,
 * but in the rare event one collides across tables we probe in a fixed order
 * (memory → project → collection → session) and return the first hit.
 */
export type EntityHit =
  | { kind: 'memory'; memory: Memory }
  | { kind: 'project'; project: Project }
  | { kind: 'collection'; collection: CollectionResultCardData }
  | { kind: 'session'; session: SessionDetail }
  | { kind: 'none' }

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const AGENT_ID_RE = /^agent-[0-9a-f]+$/i

export function isUuid(value: string): boolean {
  return UUID_RE.test(value.trim())
}

/**
 * Classify a single UUID into the entity it identifies, regardless of which
 * page or search tab the caller is on. Probes the existing API endpoints in
 * priority order and returns the first match. Each probe swallows its own
 * 404/error so the chain continues.
 *
 * For sessions there is one identifier: the session id (the JSONL filename).
 * The grace-period translation of pre-consolidation db uuids is over, so an id
 * minted before the migration no longer resolves.
 *
 * Session ids are not always UUID-shaped — subagent transcripts use an
 * `agent-<hex>` form — so the shape gate accepts those too. Memories, projects
 * and collections are genuinely uuid-keyed, so an agent-shaped id skips
 * straight to the session probe rather than making three lookups that cannot
 * match.
 */
export async function whatIsIt(id: string): Promise<EntityHit> {
  const uuid = id.trim()
  const agentShaped = AGENT_ID_RE.test(uuid)
  if (!isUuid(uuid) && !agentShaped) return { kind: 'none' }

  // An agent-shaped id can only be a session — skip the uuid-keyed probes.
  if (agentShaped) {
    try {
      const res = await getSession(uuid, false)
      if (res.session) return { kind: 'session', session: res.session }
    } catch {
      // not a session
    }
    return { kind: 'none' }
  }

  // 1. Memory
  try {
    const memory = await getMemory(uuid)
    if (memory) return { kind: 'memory', memory }
  } catch {
    // not a memory — keep probing
  }

  // 2. Project
  try {
    const project = await getProject(uuid)
    if (project?.id) return { kind: 'project', project }
  } catch {
    // not a project
  }

  // 3. Collection (global by-id lookup)
  try {
    const collection = await getCollectionById(uuid)
    if (collection) return { kind: 'collection', collection }
  } catch {
    // collection lookup failed
  }

  // 4. Session (by session id)
  try {
    const res = await getSession(uuid, false)
    if (res.session) return { kind: 'session', session: res.session }
  } catch {
    // not a session
  }

  return { kind: 'none' }
}
