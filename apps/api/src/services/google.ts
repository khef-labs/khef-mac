/**
 * Google integration service.
 * Uses gcloud CLI for authentication - no OAuth flow needed.
 */

import * as fs from 'fs'
import * as path from 'path'
import { isGcloudInstalled, getGcloudAccount, getGcloudAccessToken } from './gcloud'
import { getGeminiSettings } from './gemini'
import { renderDiagramToPng, parsePngDimensions, type DiagramType } from './diagram'
import { query } from '../db/client'

const DIAGRAM_TYPES = new Set<DiagramType>(['mermaid', 'd2', 'plantuml', 'graphviz'])

// Cap diagram width when pushing to Google Docs so big diagrams don't get clipped at page boundaries.
const GOOGLE_DOC_MAX_DIAGRAM_WIDTH = 900

// Google API base URLs
export const GOOGLE_DRIVE_API_URL = 'https://www.googleapis.com/drive/v3'
export const GOOGLE_DOCS_API_URL = 'https://docs.googleapis.com/v1/documents'

// Types
export interface GoogleStatus {
  available: boolean
  reason?: 'gcloud_not_installed' | 'gcloud_not_authenticated'
  email?: string
}

export interface GoogleDocContent {
  id: string
  title: string
  content: string // markdown
  url: string
}

export interface GoogleComment {
  id: string
  author: string
  content: string
  quotedText: string | null  // The text the comment was anchored to
  createdTime: string
  resolved: boolean
  replies: GoogleCommentReply[]
}

export interface GoogleCommentReply {
  id: string
  author: string
  content: string
  createdTime: string
}

// Cache for status check (avoid repeated shell calls)
let statusCache: { status: GoogleStatus; timestamp: number } | null = null
const STATUS_CACHE_TTL = 30_000 // 30 seconds

// Cache for access token (refresh before expiry)
let tokenCache: { token: string; timestamp: number } | null = null
const TOKEN_CACHE_TTL = 55 * 60_000 // 55 minutes (tokens last 60 min)

/**
 * Decode HTML entities in a string.
 */
function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')  // Must be last
}

/**
 * Check if gcloud CLI is available and authenticated.
 */
export async function checkGoogleStatus(): Promise<GoogleStatus> {
  // Return cached status if fresh
  if (statusCache && Date.now() - statusCache.timestamp < STATUS_CACHE_TTL) {
    return statusCache.status
  }

  if (!await isGcloudInstalled()) {
    const status: GoogleStatus = { available: false, reason: 'gcloud_not_installed' }
    statusCache = { status, timestamp: Date.now() }
    return status
  }

  try {
    const email = await getGcloudAccount()

    if (!email) {
      const status: GoogleStatus = { available: false, reason: 'gcloud_not_authenticated' }
      statusCache = { status, timestamp: Date.now() }
      return status
    }

    const status: GoogleStatus = { available: true, email }
    statusCache = { status, timestamp: Date.now() }
    return status
  } catch {
    const status: GoogleStatus = { available: false, reason: 'gcloud_not_authenticated' }
    statusCache = { status, timestamp: Date.now() }
    return status
  }
}

/**
 * Get access token from gcloud CLI.
 * Uses the configured driveAccount setting when available.
 */
export async function getGcloudToken(): Promise<string | null> {
  // Return cached token if fresh
  if (tokenCache && Date.now() - tokenCache.timestamp < TOKEN_CACHE_TTL) {
    return tokenCache.token
  }

  try {
    const settings = await getGeminiSettings()
    const account = settings.driveAccount || undefined
    const token = await getGcloudAccessToken(account)

    if (!token) {
      return null
    }

    tokenCache = { token, timestamp: Date.now() }
    return token
  } catch {
    return null
  }
}

/**
 * Format a Drive API error with actionable hints for common auth issues.
 */
function driveApiError(action: string, status: number, body: string): Error {
  if (status === 403) {
    return new Error(
      `${action}: Drive API access denied (403). ` +
      'Re-authenticate with: gcloud auth login --enable-gdrive-access --force'
    )
  }
  if (status === 401) {
    return new Error(
      `${action}: Token invalid or expired (401). ` +
      'Re-authenticate with: gcloud auth login --enable-gdrive-access --force'
    )
  }
  return new Error(`${action}: ${status} - ${body}`)
}

/**
 * Make a Drive API request with automatic token refresh on 401/403.
 * On auth failure: invalidates the cached token, fetches a fresh one, and retries once.
 */
async function driveApiFetch(url: string, options?: RequestInit): Promise<Response> {
  const token = await getGcloudToken()
  if (!token) {
    throw new Error('Failed to get gcloud access token')
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    ...(options?.headers as Record<string, string> || {}),
  }

  const res = await fetch(url, { ...options, headers })

  if (res.status === 401 || res.status === 403) {
    // Invalidate cached token and retry with a fresh one
    tokenCache = null
    const freshToken = await getGcloudToken()
    if (!freshToken) {
      throw new Error('Failed to get gcloud access token after refresh')
    }

    return fetch(url, {
      ...options,
      headers: { ...headers, Authorization: `Bearer ${freshToken}` },
    })
  }

  return res
}

/**
 * Fetch a Google Doc's content as markdown.
 */
export async function fetchGoogleDoc(docId: string): Promise<GoogleDocContent> {
  // Get document metadata (title)
  const metadataRes = await driveApiFetch(
    `${GOOGLE_DRIVE_API_URL}/files/${docId}?fields=id,name,webViewLink`
  )

  if (!metadataRes.ok) {
    const body = await metadataRes.text()
    throw driveApiError('Failed to fetch document metadata', metadataRes.status, body)
  }

  const metadata = await metadataRes.json() as { id: string; name: string; webViewLink: string }

  // Export as markdown directly
  const exportRes = await driveApiFetch(
    `${GOOGLE_DRIVE_API_URL}/files/${docId}/export?mimeType=text/markdown`
  )

  if (!exportRes.ok) {
    const body = await exportRes.text()
    throw driveApiError('Failed to export document', exportRes.status, body)
  }

  const markdown = await exportRes.text()

  return {
    id: metadata.id,
    title: metadata.name,
    content: markdown,
    url: metadata.webViewLink,
  }
}

/**
 * Fetch comments from a Google Doc.
 */
export async function fetchDocComments(docId: string): Promise<GoogleComment[]> {
  type Page = {
    nextPageToken?: string
    comments?: Array<{
      id: string
      author?: { displayName?: string }
      content?: string
      quotedFileContent?: { value?: string }
      createdTime?: string
      resolved?: boolean
      replies?: Array<{
        id: string
        author?: { displayName?: string }
        content?: string
        createdTime?: string
      }>
    }>
  }
  const results: NonNullable<Page['comments']> = []
  let token: string | undefined
  let restarted = false
  const seenTokens = new Set<string>()
  while (true) {
    const params = new URLSearchParams({
      pageSize: '100',
      includeDeleted: 'false',
      fields: 'nextPageToken,comments(id,author,content,quotedFileContent,createdTime,resolved,replies(id,author,content,createdTime))',
    })
    if (token) params.set('pageToken', token)
    const res = await driveApiFetch(`${GOOGLE_DRIVE_API_URL}/files/${encodeURIComponent(docId)}/comments?${params}`)
    if (!res.ok) {
      if (token && res.status === 400 && !restarted) {
        restarted = true; results.length = 0; token = undefined; seenTokens.clear(); continue
      }
      throw driveApiError('Failed to fetch comments', res.status, await res.text())
    }
    const page = await res.json() as Page
    results.push(...(page.comments || []))
    token = page.nextPageToken
    if (token && seenTokens.has(token)) throw new Error('Google returned a repeated comments page token')
    if (token) seenTokens.add(token)
    if (!token) break
  }

  // Drive defines embedded replies as the full chronological list.
  return [...new Map(results.map(c => [c.id, c])).values()].map((c) => ({
    id: c.id,
    author: c.author?.displayName || 'Unknown',
    content: c.content || '',
    quotedText: c.quotedFileContent?.value ? decodeHtmlEntities(c.quotedFileContent.value) : null,
    createdTime: c.createdTime || '',
    resolved: c.resolved || false,
    replies: (c.replies || []).map((r) => ({
      id: r.id,
      author: r.author?.displayName || 'Unknown',
      content: r.content || '',
      createdTime: r.createdTime || '',
    })),
  }))
}

/**
 * Fetch full-resolution image URLs from the Google Docs API.
 * Returns a map of image reference name (e.g., "image1") to contentUri URL,
 * ordered by appearance in the document body.
 */
export async function fetchDocImageUrls(docId: string): Promise<Map<string, string>> {
  const res = await driveApiFetch(
    `${GOOGLE_DOCS_API_URL}/${docId}?fields=inlineObjects,body.content`
  )

  if (!res.ok) {
    return new Map() // Non-fatal: fall back to base64 thumbnails
  }

  const doc = await res.json() as {
    inlineObjects?: Record<string, {
      inlineObjectProperties?: {
        embeddedObject?: {
          imageProperties?: { contentUri?: string }
        }
      }
    }>
    body?: {
      content?: Array<{
        paragraph?: {
          elements?: Array<{
            inlineObjectElement?: { inlineObjectId?: string }
          }>
        }
      }>
    }
  }

  if (!doc.inlineObjects || !doc.body?.content) {
    return new Map()
  }

  // Walk the document body to get inline objects in order of appearance
  const orderedIds: string[] = []
  for (const block of doc.body.content) {
    if (!block.paragraph?.elements) continue
    for (const el of block.paragraph.elements) {
      if (el.inlineObjectElement?.inlineObjectId) {
        orderedIds.push(el.inlineObjectElement.inlineObjectId)
      }
    }
  }

  // Map ordered object IDs to "imageN" reference names with contentUri
  const imageUrls = new Map<string, string>()
  let imageIndex = 1
  for (const objId of orderedIds) {
    const obj = doc.inlineObjects[objId]
    const uri = obj?.inlineObjectProperties?.embeddedObject?.imageProperties?.contentUri
    if (uri) {
      imageUrls.set(`image${imageIndex}`, uri)
      imageIndex++
    }
  }

  return imageUrls
}

/**
 * Download an image from a URL using gcloud authentication.
 * Returns the image data and detected mime type.
 */
async function downloadAuthenticatedImage(url: string): Promise<{ data: Buffer; mimeType: string } | null> {
  try {
    const res = await driveApiFetch(url)
    if (!res.ok) return null

    const contentType = res.headers.get('content-type') || 'image/png'
    const mimeType = contentType.split(';')[0].trim()
    const arrayBuffer = await res.arrayBuffer()
    return { data: Buffer.from(arrayBuffer), mimeType }
  } catch {
    return null
  }
}

/**
 * Max length of comments.anchor_text (VARCHAR(500)). A Google Doc comment can
 * quote an arbitrarily long passage, so the quoted text must be capped to this
 * width before it is inserted, or Postgres raises 22001 (value too long).
 */
export const ANCHOR_TEXT_MAX_LEN = 500;

/** Cap quoted text to the anchor_text column width. */
export function capAnchorText(quotedText: string): string {
  return quotedText.slice(0, ANCHOR_TEXT_MAX_LEN);
}

/**
 * Find anchor context for a quoted text within content.
 * Returns prefix/suffix to help disambiguate if the text appears multiple times.
 */
export function findAnchorContext(
  content: string,
  quotedText: string,
  contextLength = 50
): { found: boolean; anchorPrefix: string | null; anchorSuffix: string | null } {
  if (!quotedText) {
    return { found: false, anchorPrefix: null, anchorSuffix: null }
  }

  const index = content.indexOf(quotedText)
  if (index === -1) {
    // Try case-insensitive search as fallback
    const lowerContent = content.toLowerCase()
    const lowerQuoted = quotedText.toLowerCase()
    const lowerIndex = lowerContent.indexOf(lowerQuoted)

    if (lowerIndex === -1) {
      return { found: false, anchorPrefix: null, anchorSuffix: null }
    }

    // Use the actual case from content
    const prefixStart = Math.max(0, lowerIndex - contextLength)
    const suffixEnd = Math.min(content.length, lowerIndex + quotedText.length + contextLength)

    return {
      found: true,
      anchorPrefix: lowerIndex > 0 ? content.slice(prefixStart, lowerIndex) : null,
      anchorSuffix: lowerIndex + quotedText.length < content.length
        ? content.slice(lowerIndex + quotedText.length, suffixEnd)
        : null,
    }
  }

  const prefixStart = Math.max(0, index - contextLength)
  const suffixEnd = Math.min(content.length, index + quotedText.length + contextLength)

  return {
    found: true,
    anchorPrefix: index > 0 ? content.slice(prefixStart, index) : null,
    anchorSuffix: index + quotedText.length < content.length
      ? content.slice(index + quotedText.length, suffixEnd)
      : null,
  }
}

/**
 * Format comments as markdown section.
 * @deprecated Use anchored comments instead when possible
 */
export function formatCommentsAsMarkdown(comments: GoogleComment[]): string {
  if (comments.length === 0) {
    return ''
  }

  const lines: string[] = ['', '---', '', '## Comments', '']

  for (const comment of comments) {
    const date = comment.createdTime
      ? new Date(comment.createdTime).toLocaleDateString('en-US', {
          month: 'short',
          day: 'numeric',
          year: 'numeric',
        })
      : ''

    lines.push(`> **${comment.author}** (${date}):`)
    lines.push(`> ${comment.content.replace(/\n/g, '\n> ')}`)

    // Add replies indented
    for (const reply of comment.replies) {
      const replyDate = reply.createdTime
        ? new Date(reply.createdTime).toLocaleDateString('en-US', {
            month: 'short',
            day: 'numeric',
            year: 'numeric',
          })
        : ''
      lines.push(`>`)
      lines.push(`> - **${reply.author}** (${replyDate}): ${reply.content}`)
    }

    if (comment.resolved) {
      lines.push(`> [Resolved]`)
    }

    lines.push('')
  }

  return lines.join('\n')
}

/**
 * Parse a Google Doc URL or ID to extract the document ID.
 */
export function parseGoogleDocId(input: string): string | null {
  // Already a bare ID (no slashes, reasonable length)
  if (!input.includes('/') && input.length >= 20 && input.length <= 60) {
    return input
  }

  // URL patterns:
  // https://docs.google.com/document/d/DOC_ID/edit
  // https://docs.google.com/document/d/DOC_ID/edit?...
  // https://docs.google.com/document/d/DOC_ID
  const match = input.match(/\/document\/d\/([a-zA-Z0-9_-]+)/)
  return match ? match[1] : null
}

/**
 * Extract the tab ID from a multi-tab Google Doc URL.
 * Tab IDs look like `t.abc123def456` and appear as `?tab=...` (or `&tab=...`).
 * Also tolerates a `#tab=...` fragment form some clients emit.
 */
export function parseGoogleDocTabId(input: string): string | null {
  if (!input || !input.includes('tab=')) return null
  const match = input.match(/[?&#]tab=(t\.[a-zA-Z0-9_-]+)/)
  return match ? match[1] : null
}

/**
 * Invalidate cached status (useful after auth changes).
 */
export function invalidateGoogleStatusCache(): void {
  statusCache = null
  tokenCache = null
}

// ---- Image extraction from Google Doc markdown ----

interface ExtractedImage {
  refName: string   // e.g., "image1"
  mimeType: string  // e.g., "image/png"
  data: Buffer
}

/**
 * Regex to match reference-style image definitions with data URIs.
 * Google Docs markdown export produces: [imageN]: <data:image/png;base64,...>
 */
const IMAGE_REF_RE = /^\[([^\]]+)\]:\s*<data:(image\/[^;]+);base64,([^>]+)>$/gm

/**
 * Parse reference-style base64 image definitions from markdown content.
 * Returns the extracted images and the markdown with those definitions removed.
 */
function parseBase64ImageRefs(markdown: string): { images: ExtractedImage[]; cleanedMarkdown: string } {
  const images: ExtractedImage[] = []
  const cleanedMarkdown = markdown.replace(IMAGE_REF_RE, (_match, refName, mimeType, base64Data) => {
    images.push({
      refName,
      mimeType,
      data: Buffer.from(base64Data, 'base64'),
    })
    return '' // Remove the definition line; will be replaced with a local URL ref
  })

  return { images, cleanedMarkdown }
}

/**
 * Get the file extension for an image mime type.
 */
function imageExtension(mimeType: string): string {
  const map: Record<string, string> = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/gif': 'gif',
    'image/webp': 'webp',
    'image/svg+xml': 'svg',
  }
  return map[mimeType] || 'png'
}

/**
 * Get the storage path from settings, falling back to ./uploads.
 */
async function getStoragePath(): Promise<string> {
  const rows = await query<{ value: string }>(
    "SELECT value FROM settings WHERE key = 'files.storagePath'"
  )
  return rows.length > 0 ? rows[0].value : './uploads'
}

/**
 * Build a date-organized storage directory: {storagePath}/{projectHandle}/{YYYY}/{MM}/
 */
export async function buildStorageDir(projectHandle: string): Promise<string> {
  const storagePath = await getStoragePath()
  const now = new Date()
  const year = now.getFullYear().toString()
  const month = (now.getMonth() + 1).toString().padStart(2, '0')
  const dir = path.join(storagePath, projectHandle, year, month)
  await fs.promises.mkdir(dir, { recursive: true })
  return dir
}

/**
 * Extract images from Google Doc markdown, fetch full-resolution versions via Docs API,
 * save them as local files, and rewrite the markdown references to point to /api/files/:id.
 *
 * Falls back to base64 thumbnails from the markdown export if Docs API images are unavailable.
 */
export async function localizeDocImages(
  markdown: string,
  projectId: string,
  memoryId: string,
  projectHandle: string,
  docId?: string,
): Promise<string> {
  const { images, cleanedMarkdown } = parseBase64ImageRefs(markdown)

  if (images.length === 0) {
    return markdown // No images to process
  }

  // Try to get full-resolution image URLs from Docs API
  let highResUrls = new Map<string, string>()
  if (docId) {
    try {
      highResUrls = await fetchDocImageUrls(docId)
    } catch {
      // Fall back to base64 thumbnails
    }
  }

  const storageDir = await buildStorageDir(projectHandle)

  // Build new reference definitions
  const newRefs: string[] = []

  for (const img of images) {
    const fileId = crypto.randomUUID()
    let imageData = img.data
    let mimeType = img.mimeType

    // Try full-resolution image from Docs API
    const highResUrl = highResUrls.get(img.refName)
    if (highResUrl) {
      const downloaded = await downloadAuthenticatedImage(highResUrl)
      if (downloaded) {
        imageData = downloaded.data
        mimeType = downloaded.mimeType
      }
    }

    const ext = imageExtension(mimeType)
    const filename = `${fileId}.${ext}`
    const filePath = path.join(storageDir, filename)

    // Write file to disk
    await fs.promises.writeFile(filePath, imageData)

    // Insert file record with memory_id for cleanup tracking
    await query(
      `INSERT INTO files (id, project_id, filename, original_filename, mime_type, size, path, memory_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [fileId, projectId, filename, `${img.refName}.${ext}`, mimeType, imageData.length, filePath, memoryId]
    )

    // Add new reference pointing to local file API
    newRefs.push(`[${img.refName}]: /api/files/${fileId}`)
  }

  // Append the new reference definitions at the end
  return cleanedMarkdown.trimEnd() + '\n\n' + newRefs.join('\n') + '\n'
}

/**
 * Delete all files associated with a memory (both from disk and DB).
 * Called before re-syncing to avoid stale file accumulation.
 * Note: DB records with memory_id are CASCADE-deleted when the memory is deleted,
 * but disk files need explicit cleanup.
 */
export async function deleteMemoryFiles(memoryId: string): Promise<number> {
  const files = await query<{ id: string; path: string }>(
    'SELECT id, path FROM files WHERE memory_id = $1',
    [memoryId]
  )

  for (const file of files) {
    try {
      await fs.promises.unlink(file.path)
    } catch {
      // File already gone, ignore
    }
  }

  if (files.length > 0) {
    await query('DELETE FROM files WHERE memory_id = $1', [memoryId])
  }

  return files.length
}
