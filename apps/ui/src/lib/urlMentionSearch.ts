import { API_BASE } from './apiBase'

export function isHttpUrlQuery(value: string): boolean {
  const text = value.trim()
  if (!/^https?:\/\//i.test(text) || /[\s\u0000-\u001f\u007f]/.test(text))
    return false
  try {
    return Boolean(new URL(text).hostname)
  } catch {
    return false
  }
}

export interface UrlMention {
  raw_url: string
  evidence: string
  excerpt: string
  href: string
}
export interface UrlMentionOwner {
  id: string
  title: string | null
  project_handle: string | null
  project_display_name: string | null
  updated_at: string | null
  evidence: string[]
  mentions: UrlMention[]
}
export interface UrlMentionResponse {
  sessions: UrlMentionOwner[]
  memories: UrlMentionOwner[]
  meta: {
    mode: 'url'
    indexing_pending: boolean
    totals: Record<string, number>
    offset: number
    limit: number
  }
}

export async function searchUrlMentions(
  query: string,
  projectIds: string,
  offset = 0,
  signal?: AbortSignal,
): Promise<UrlMentionResponse> {
  const params = new URLSearchParams({
    q: query,
    backends: 'sessions,memories',
    limit: '20',
    offset: String(offset),
  })
  if (projectIds) params.set('project_ids', projectIds)
  const response = await fetch(`${API_BASE}/search?${params}`, { signal })
  if (!response.ok) throw new Error(`URL lookup failed (${response.status})`)
  const result = await response.json()
  if (result.meta?.mode !== 'url')
    throw new Error(
      'The API does not support URL-mention lookup yet. Restart the updated API.',
    )
  return result
}
