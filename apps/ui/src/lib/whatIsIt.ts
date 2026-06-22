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

export function isUuid(value: string): boolean {
  return UUID_RE.test(value.trim())
}

/**
 * Classify a single UUID into the entity it identifies, regardless of which
 * page or search tab the caller is on. Probes the existing API endpoints in
 * priority order and returns the first match. Each probe swallows its own
 * 404/error so the chain continues.
 *
 * For sessions, `getSession` (GET /api/sessions/:id) resolves either the db row
 * id or the session file UUID, so both forms work.
 */
export async function whatIsIt(id: string): Promise<EntityHit> {
  const uuid = id.trim()
  if (!isUuid(uuid)) return { kind: 'none' }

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

  // 4. Session (dual lookup: db row id or file UUID)
  try {
    const res = await getSession(uuid, false)
    if (res.session) return { kind: 'session', session: res.session }
  } catch {
    // not a session
  }

  return { kind: 'none' }
}
