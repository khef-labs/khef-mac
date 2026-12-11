import { API_BASE } from './apiBase'
import type { GlobalCollection } from './api'

export interface TeamSpaceSearch {
  collections: GlobalCollection[]
  memories: Array<{
    id: string
    title: string
    project_id: string
    content_excerpt?: string
    path: string
    collection: { id: string; name: string; url: string }
    mentions?: Array<{ evidence: string; excerpt: string; href: string }>
  }>
  meta: {
    team_id: string
    mode?: string
    indexing_pending?: boolean
    memory_search_meta?: {
      degraded: boolean
      reason?: string
      failure_stage?: string
    }
    collection_pagination?: { total_count: number; has_more?: boolean }
    memory_pagination?: {
      total_count: number
      has_more: boolean
      total_count_is_exact: boolean
    }
  }
}
export async function teamSpaceRequest<T>(
  path: string,
  body?: unknown,
  method = body ? 'POST' : 'GET',
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, {
    method,
    signal,
    ...(body
      ? {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }
      : {}),
  })
  if (!response.ok) {
    let message = `Request failed (${response.status})`
    try {
      const data = await response.json()
      message = data.error || message
    } catch {}
    throw new Error(message)
  }
  return response.status === 204 ? (undefined as T) : response.json()
}
