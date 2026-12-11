import { useCallback, useEffect, useRef, useState } from 'preact/hooks'
import type { Comment } from '../types'
import { getCommentPage } from '../lib/api'

type Replies = Record<string, { total_count: number; next_cursor: string | null }>
const merge = (first: Comment[], second: Comment[]) => [...new Map([...first, ...second].map(row => [row.id, row])).values()]

export function useCommentPages(entity: 'memory' | 'plan', id: string) {
  const [comments, setComments] = useState<Comment[]>([])
  const [next, setNext] = useState<string | null>(null)
  const [replies, setReplies] = useState<Replies>({})
  const [total, setTotal] = useState(0)
  const [openCount, setOpenCount] = useState(0)
  const [resolvedThreadCount, setResolvedThreadCount] = useState(0)
  const [resolvedCommentCount, setResolvedCommentCount] = useState(0)
  const [isLoading, setIsLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const currentKey = `${entity}:${id}`
  const key = useRef(currentKey)
  key.current = currentKey
  const generation = useRef(0)
  const busy = useRef(false)
  const pageCount = useRef(1)
  const replyPageCounts = useRef<Record<string, number>>({})

  const retainedTargets = useRef<Set<string>>(new Set())
  const fetchComments = useCallback(async (targetId?: string) => {
    const expectedKey = `${entity}:${id}`
    if (key.current !== expectedKey) return
    if (targetId) retainedTargets.current.add(targetId)
    const request = ++generation.current
    const valid = () => key.current === expectedKey && generation.current === request
    busy.current = true
    setIsLoading(true)
    setError(null)
    if (!id) { setComments([]); setIsLoading(false); busy.current = false; return }
    try {
      let rows: Comment[] = []
      let cursor: string | undefined
      let replyState: Replies = {}
      let page
      for (let index = 0; index < pageCount.current; index++) {
        page = await getCommentPage(entity, id, { after: cursor })
        if (!valid()) return
        rows = merge(rows, page.comments)
        replyState = { ...replyState, ...page.replies }
        cursor = page.next_cursor || undefined
        if (!cursor) break
      }
      const linkedId = window.location.hash.match(/^#comment-([0-9a-f-]+)$/i)?.[1]
      if (linkedId) retainedTargets.current.add(linkedId)
      for (const target of retainedTargets.current) {
        const linked = await getCommentPage(entity, id, { target_id: target })
        if (!valid()) return
        rows = merge(rows, linked.comments)
        replyState = { ...linked.replies, ...replyState }
      }
      for (const [parent, count] of Object.entries(replyPageCounts.current)) {
        for (let index = 1; index < count && replyState[parent]?.next_cursor; index++) {
          const result = await getCommentPage(entity, id, { parent_id: parent, after: replyState[parent].next_cursor! })
          if (!valid()) return
          rows = merge(rows, result.comments)
          replyState[parent].next_cursor = result.next_cursor
        }
      }
      if (valid() && page) {
        setComments(rows); setNext(cursor || null); setReplies(replyState)
        setTotal(page.total_count); setOpenCount(page.open_count); setResolvedThreadCount(page.resolved_threads); setResolvedCommentCount(page.resolved_comments)
      }
    } catch (err) {
      if (valid()) setError(err instanceof Error ? err.message : 'Could not load comments')
    } finally {
      if (valid()) { busy.current = false; setIsLoading(false) }
    }
  }, [entity, id])

  useEffect(() => {
    pageCount.current = 1; replyPageCounts.current = {}; retainedTargets.current.clear(); setComments([]); setNext(null)
    setReplies({}); setTotal(0); setOpenCount(0); setResolvedThreadCount(0); setResolvedCommentCount(0)
    void fetchComments()
    return () => { generation.current++; busy.current = false }
  }, [fetchComments])

  const loadMore = useCallback(async (parent?: string) => {
    const cursor = parent ? replies[parent]?.next_cursor : next
    if (!id || !cursor || busy.current || key.current !== `${entity}:${id}`) return
    busy.current = true; setIsLoading(true); setError(null)
    const request = generation.current
    const expectedKey = `${entity}:${id}`
    const valid = () => key.current === expectedKey && request === generation.current
    try {
      const page = await getCommentPage(entity, id, { after: cursor, parent_id: parent })
      if (!valid()) return
      setComments(rows => merge(rows, page.comments))
      if (parent) {
        setReplies(state => ({ ...state, [parent]: { ...state[parent], next_cursor: page.next_cursor } }))
        replyPageCounts.current[parent] = (replyPageCounts.current[parent] || 1) + 1
      } else {
        setNext(page.next_cursor); setReplies(state => ({ ...state, ...page.replies }))
        setTotal(page.total_count); setOpenCount(page.open_count); setResolvedThreadCount(page.resolved_threads); setResolvedCommentCount(page.resolved_comments); pageCount.current++
      }
    } catch (err) {
      if (valid()) setError(err instanceof Error ? err.message : 'Could not load comments')
    } finally {
      if (valid()) { busy.current = false; setIsLoading(false) }
    }
  }, [entity, id, next, replies])

  useEffect(() => {
    const changed = () => { void fetchComments() }
    window.addEventListener('hashchange', changed)
    return () => window.removeEventListener('hashchange', changed)
  }, [fetchComments])

  return { comments, isLoading, loadError: error, hasMore: !!next, replies,
    totalThreads: total, openThreadCount: openCount, resolvedThreadCount, resolvedCommentCount, fetchComments, loadMore }
}
