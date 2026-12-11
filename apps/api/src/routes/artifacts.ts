/**
 * Claude Artifact import routes.
 * Classifies artifact HTML and imports it as a khef memory — canvas/widget
 * for interactive content, markdown reference for documents.
 */

import { FastifyPluginAsync } from 'fastify'
import { getClient } from '../db/client'
import { resolveProject } from './projects'
import { isValidHandle } from '../utils/slugify'
import { sanitizeTags } from '../utils/tags'
import { classifyArtifactHtml, convertArtifactToMarkdown, looksLikeHtml } from '../services/artifact-import'

interface ImportArtifactBody {
  html: string
  project_id: string
  source_url?: string
  source_type?: 'claude-artifact' | 'claude-doc'
  handle?: string
  title?: string
  tags?: string[]
  mode?: 'auto' | 'markdown' | 'html'
}

const VALID_MODES = ['auto', 'markdown', 'html'] as const

// 10 MiB — generous headroom over Fastify's 1 MiB JSON default for
// self-contained artifact HTML (which can carry inline CSS/JS/base64 assets).
const MAX_ARTIFACT_BYTES = 10 * 1024 * 1024

const CHUNK_SIZE = 2000

const chunkText = (text: string): string[] => {
  if (text.length <= CHUNK_SIZE) return [text]
  const chunks: string[] = []
  let start = 0
  while (start < text.length) {
    chunks.push(text.slice(start, start + CHUNK_SIZE))
    start += CHUNK_SIZE
  }
  return chunks
}

const titleFromHtml = (html: string): string => {
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
  if (match && match[1].trim()) return match[1].trim().slice(0, 200)
  return 'Imported Artifact'
}

const artifactRoutes: FastifyPluginAsync = async (fastify) => {
  // POST /api/artifacts/import - Classify artifact HTML and create a memory
  fastify.post<{ Body: ImportArtifactBody }>(
    '/import',
    { bodyLimit: MAX_ARTIFACT_BYTES },
    async (request, reply) => {
    // Validate the body shape BEFORE destructuring — request.body can be
    // `null` (a syntactically valid JSON body), which destructuring
    // `const { html } = null` throws on, producing an uncaught 500 instead
    // of a clean 400.
    if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body)) {
      return reply.code(400).send({ error: 'Request body must be a JSON object' })
    }

    const {
      html,
      project_id,
      source_url,
      source_type = 'claude-artifact',
      handle: inputHandle,
      title: inputTitle,
      tags = [],
      mode = 'html',
    } = request.body

    if (!html || typeof html !== 'string' || !html.trim()) {
      return reply.code(400).send({ error: 'html is required' })
    }
    if (!looksLikeHtml(html)) {
      return reply.code(400).send({
        error: 'html does not look like an HTML document (no HTML tags found). Pass the artifact\'s raw HTML, not a URL or artifact ID.',
      })
    }
    if (!project_id || typeof project_id !== 'string') {
      return reply.code(400).send({ error: 'project_id is required' })
    }
    if (!VALID_MODES.includes(mode)) {
      return reply.code(400).send({ error: `Invalid mode: ${mode}. Must be one of: ${VALID_MODES.join(', ')}` })
    }
    if (!['claude-artifact', 'claude-doc'].includes(source_type)) {
      return reply.code(400).send({ error: 'source_type must be claude-artifact or claude-doc' })
    }
    if (source_url !== undefined && typeof source_url !== 'string') {
      return reply.code(400).send({ error: 'source_url must be a string' })
    }
    if (inputHandle !== undefined && typeof inputHandle !== 'string') {
      return reply.code(400).send({ error: 'handle must be a string' })
    }
    if (inputTitle !== undefined && typeof inputTitle !== 'string') {
      return reply.code(400).send({ error: 'title must be a string' })
    }
    if (tags !== undefined && (!Array.isArray(tags) || tags.some((t) => typeof t !== 'string'))) {
      return reply.code(400).send({ error: 'tags must be an array of strings' })
    }

    const project = await resolveProject(project_id)
    if (!project) {
      return reply.code(404).send({ error: 'Project not found' })
    }

    const classification = classifyArtifactHtml(html)
    const verdict = mode === 'auto' ? classification.verdict : mode === 'markdown' ? 'document' : 'interactive'
    const isDocument = verdict === 'document'

    const content = isDocument ? convertArtifactToMarkdown(html) : html
    const type = isDocument ? 'reference' : 'canvas'
    const subtype = isDocument ? undefined : 'widget'

    const rawTitle = (inputTitle || titleFromHtml(html)).slice(0, 180)
    const handle = (inputHandle || rawTitle)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 50)

    const finalHandleBase = handle || `imported-artifact-${Date.now().toString(36)}`
    if (!isValidHandle(finalHandleBase)) {
      return reply.code(400).send({
        error: 'Invalid handle format. Use lowercase letters, numbers and hyphens.',
      })
    }

    const client = await getClient()

    try {
      await client.query('BEGIN')

      let typeResult: { rows: { id: string }[] }
      if (subtype) {
        typeResult = await client.query<{ id: string }>(
          `SELECT mt.id
           FROM memory_types mt
           INNER JOIN memory_types mt_parent ON mt.parent_id = mt_parent.id
           WHERE mt.name = $1 AND mt_parent.name = $2
           LIMIT 1`,
          [subtype, type]
        )
      } else {
        typeResult = await client.query<{ id: string }>(
          `SELECT id FROM memory_types WHERE name = $1 LIMIT 1`,
          [type]
        )
      }
      if (typeResult.rows.length === 0) {
        await client.query('ROLLBACK')
        return reply.code(400).send({ error: `Invalid memory type: ${subtype || type}` })
      }
      const memoryTypeId = typeResult.rows[0].id

      let defaultStatusResult = await client.query<{ id: string }>(
        'SELECT id FROM memory_type_statuses WHERE memory_type_id = $1 AND sort_order = 0 LIMIT 1',
        [memoryTypeId]
      )
      if (defaultStatusResult.rows.length === 0) {
        defaultStatusResult = await client.query<{ id: string }>(
          `SELECT mts.id FROM memory_type_statuses mts
           INNER JOIN memory_types mt ON mt.parent_id = mts.memory_type_id
           WHERE mt.id = $1
           ORDER BY mts.sort_order LIMIT 1`,
          [memoryTypeId]
        )
      }
      const defaultStatusId = defaultStatusResult.rows.length > 0 ? defaultStatusResult.rows[0].id : null

      let finalHandle = finalHandleBase
      for (let suffix = 2; suffix < 1000; suffix += 1) {
        const handleCheck = await client.query(
          'SELECT id FROM memories WHERE project_id = $1 AND handle = $2',
          [project.id, finalHandle]
        )
        if (handleCheck.rows.length === 0) break
        finalHandle = `${finalHandleBase}-${suffix}`.slice(0, 60)
      }

      // rawTitle is capped at 180 (not 200) chars precisely so " (N)" suffixes
      // (max 6 chars for a 3-digit N) never push the DB column's 200-char
      // limit — 180 + 6 = 186, always well under.
      let finalTitle = rawTitle
      for (let suffix = 2; suffix < 1000; suffix += 1) {
        const titleCheck = await client.query(
          'SELECT id FROM memories WHERE project_id = $1 AND title = $2',
          [project.id, finalTitle]
        )
        if (titleCheck.rows.length === 0) break
        finalTitle = `${rawTitle} (${suffix})`
      }

      const memoryResult = await client.query<{ id: string; created_at: string; updated_at: string }>(
        `INSERT INTO memories (project_id, handle, title, content, memory_type_id, status_id)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, created_at, updated_at`,
        [project.id, finalHandle, finalTitle, content, memoryTypeId, defaultStatusId]
      )
      const memory = memoryResult.rows[0]

      const chunks = chunkText(content)
      if (chunks.length > 1) {
        for (let i = 0; i < chunks.length; i++) {
          await client.query(
            'INSERT INTO memory_chunks (memory_id, chunk_index, content) VALUES ($1, $2, $3)',
            [memory.id, i, chunks[i]]
          )
        }
      }

      const validTags = sanitizeTags(tags)
      for (const tagName of validTags) {
        let tagResult = await client.query<{ id: string }>('SELECT id FROM tags WHERE name = $1', [tagName])
        if (tagResult.rows.length === 0) {
          tagResult = await client.query<{ id: string }>('INSERT INTO tags (name) VALUES ($1) RETURNING id', [tagName])
        }
        await client.query(
          'INSERT INTO memory_tags (memory_id, tag_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
          [memory.id, tagResult.rows[0].id]
        )
      }

      const metadataFields = [
        { field: 'external-source-type', value: source_type },
        ...(source_url ? [{ field: 'external-source-url', value: source_url }] : []),
        { field: 'external-source-last-synced-at', value: new Date().toISOString() },
      ]
      for (const { field, value } of metadataFields) {
        const metaResult = await client.query<{ id: string }>(
          "SELECT id FROM metadata WHERE entity_type = 'memory' AND field = $1",
          [field]
        )
        if (metaResult.rows.length > 0) {
          await client.query(
            `INSERT INTO memory_metadata (memory_id, metadata_id, value)
             VALUES ($1, $2, $3)
             ON CONFLICT (memory_id, metadata_id) DO UPDATE SET value = $3, updated_at = NOW()`,
            [memory.id, metaResult.rows[0].id, value]
          )
        }
      }

      await client.query('COMMIT')

      return {
        memory: {
          id: memory.id,
          handle: finalHandle,
          title: finalTitle,
          type: subtype || type,
          ...(subtype ? { parent_type: type } : {}),
          project_id: project.id,
          created_at: memory.created_at,
          updated_at: memory.updated_at,
        },
        verdict, // effective verdict — reflects the mode override, used to pick reference vs widget
        mode,
        // The raw classifier output is nested together so a caller can never
        // accidentally pair the effective verdict with the RAW confidence/
        // reasons (e.g. verdict: "interactive" from a forced mode:"html"
        // override, paired with confidence: 0.95 and reasons: ["no script
        // content found"] from the original document classification —
        // contradictory if read as if they described the same verdict).
        classification: {
          verdict: classification.verdict,
          confidence: classification.confidence,
          reasons: classification.reasons,
        },
      }
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {})
      throw err
    } finally {
      client.release()
    }
  })
}

export default artifactRoutes
