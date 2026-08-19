import { useState, useEffect } from 'preact/hooks'
import { getCompletionSchema, type DbxCompletionSchema } from '../../lib/dbx-api'

/**
 * Per-connection autocomplete schema cache for the SQL editor.
 *
 * The backend's completion-schema endpoint already returns the exact nested
 * shape CodeMirror's lang-sql wants for `schema` — `{ <schema>: { <table>:
 * [cols] } }` — so the cached `schemas` object can be handed straight to
 * `sql({ schema, defaultSchema })`. Resolved schemas and in-flight promises are
 * both cached per connection so multiple tabs on one connection do not refetch.
 */

type SchemaMap = DbxCompletionSchema['schemas']

const resolvedCache = new Map<string, SchemaMap>()
const inFlight = new Map<string, Promise<TaggedSchema>>()
// Per-connection generation token. invalidateCompletionSchema bumps it; an
// in-flight fetch captures the generation at start and only writes its result
// if the generation still matches. This prevents a stale response (already
// dispatched before an invalidate/refetch) from repopulating the cache after
// the invalidation.
const generation = new Map<string, number>()

function currentGeneration(connectionId: string): number {
  return generation.get(connectionId) ?? 0
}

/** A load result tagged with the generation it ran under, so callers can drop
 *  a stale same-connection result that resolves after an invalidate/refetch. */
interface TaggedSchema {
  schemas: SchemaMap
  generation: number
}

async function loadSchema(connectionId: string): Promise<TaggedSchema> {
  const cached = resolvedCache.get(connectionId)
  if (cached) return { schemas: cached, generation: currentGeneration(connectionId) }

  const pending = inFlight.get(connectionId)
  if (pending) return pending

  const startGen = currentGeneration(connectionId)
  const promise = getCompletionSchema(connectionId)
    .then((res): TaggedSchema => {
      const schemas = res.schemas ?? {}
      // Discard the cache write if the connection was invalidated mid-load.
      if (currentGeneration(connectionId) === startGen) {
        resolvedCache.set(connectionId, schemas)
      }
      return { schemas, generation: startGen }
    })
    .finally(() => {
      // Only clear the in-flight slot if it still belongs to this generation;
      // a newer load (post-invalidate) owns it otherwise.
      if (currentGeneration(connectionId) === startGen) {
        inFlight.delete(connectionId)
      }
    })

  inFlight.set(connectionId, promise)
  return promise
}

/** Drop the cached schema for a connection so the next load refetches it. */
export function invalidateCompletionSchema(connectionId: string): void {
  resolvedCache.delete(connectionId)
  inFlight.delete(connectionId)
  // Bump the generation so any in-flight load resolving later is discarded.
  generation.set(connectionId, currentGeneration(connectionId) + 1)
}

/**
 * Returns the cached completion schema for `connectionId`, fetching it on first
 * use. Returns null until loaded (or on failure) so the editor degrades to
 * keyword-only completion rather than blocking. Guards against races when the
 * connection changes while a fetch is in flight — only the latest connection's
 * result is applied.
 */
export function useCompletionSchema(connectionId: string | null | undefined): SchemaMap | null {
  const [schema, setSchema] = useState<SchemaMap | null>(
    connectionId ? resolvedCache.get(connectionId) ?? null : null
  )

  useEffect(() => {
    if (!connectionId) {
      setSchema(null)
      return
    }

    // Show the cached value immediately if present.
    const cached = resolvedCache.get(connectionId)
    setSchema(cached ?? null)

    let active = true
    loadSchema(connectionId)
      .then((result) => {
        // Drop the result if this effect was torn down (connection switch /
        // unmount) OR a stale same-connection load resolved after an
        // invalidate/refetch bumped the generation past it.
        if (!active) return
        if (result.generation !== currentGeneration(connectionId)) return
        setSchema(result.schemas)
      })
      .catch(() => {
        // Fail soft: leave completion at keyword-only.
        if (active) setSchema(null)
      })

    return () => {
      // A connection switch (or unmount) invalidates this load's result.
      active = false
    }
  }, [connectionId])

  return schema
}
