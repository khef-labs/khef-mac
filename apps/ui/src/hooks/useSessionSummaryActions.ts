import { useCallback, useEffect, useRef, useState } from 'preact/hooks'
import { getSessionSummaryActions, startSessionSummaryAction, type SessionSummaryAction } from '../lib/api'

export const isSummaryActionRunning = (action?: SessionSummaryAction) =>
  !!action && !['summarized', 'ready', 'failed'].includes(action.phase)

export function useSessionSummaryActions(onCompleted: (action: SessionSummaryAction) => void) {
  const [actions, setActions] = useState<Record<string, SessionSummaryAction>>({})
  const [statusError, setStatusError] = useState<string | null>(null)
  const busy = useRef(new Set<string>())
  const revision = useRef(0)
  const mounted = useRef(false)
  const completed = useRef(new Set<string>())
  const onCompletedRef = useRef(onCompleted)
  onCompletedRef.current = onCompleted

  const accept = useCallback((action: SessionSummaryAction) => {
    if (['summarized', 'ready'].includes(action.phase) && !completed.current.has(action.id)) {
      completed.current.add(action.id)
      onCompletedRef.current(action)
    }
  }, [])

  useEffect(() => {
    mounted.current = true
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      const requestRevision = revision.current
      try {
        const result = await getSessionSummaryActions()
        if (stopped || requestRevision !== revision.current) return
        setActions(previous => {
          const next = Object.fromEntries(result.actions.map(action => [action.session_id, action]))
          // If the API restarts, it deliberately does not replay terminal writes.
          // Keep that interruption visible instead of silently reverting to idle.
          for (const action of Object.values(previous)) {
            if (!next[action.session_id] && isSummaryActionRunning(action)) {
              next[action.session_id] = {
                ...action, phase: 'failed', waiting_for_input: false,
                error: 'Operation tracking was interrupted. Check the job and terminal before retrying.',
              }
            } else if (!next[action.session_id] && action.phase === 'failed') {
              next[action.session_id] = action
            }
          }
          return next
        })
        result.actions.forEach(accept)
        setStatusError(null)
      } catch {
        if (!stopped) setStatusError('Status unavailable. Reconnect before starting another action.')
      } finally {
        if (!stopped) timer = setTimeout(() => { void poll() }, 2000)
      }
    }
    void poll()
    return () => { mounted.current = false; stopped = true; clearTimeout(timer) }
  }, [accept])

  const start = useCallback(async (sessionId: string, assistant: string, compact: boolean) => {
    if (busy.current.has(sessionId)) return
    busy.current.add(sessionId)
    revision.current++
    const pending: SessionSummaryAction = {
      id: 'starting-' + sessionId, session_id: sessionId, phase: 'starting', compact,
      job_id: null, snapshot_id: null, error: null, waiting_for_input: false,
      started_at: new Date().toISOString(),
    }
    setActions(previous => ({ ...previous, [sessionId]: pending }))
    try {
      const { action } = await startSessionSummaryAction(sessionId, assistant, compact)
      if (mounted.current) {
        revision.current++
        setActions(previous => ({ ...previous, [sessionId]: action }))
        setStatusError(null)
        accept(action)
      }
    } catch (error) {
      if (mounted.current) {
        revision.current++
        setActions(previous => ({
          ...previous,
          [sessionId]: { ...pending, phase: 'failed', error: (error as Error).message || 'Could not start summary action.' },
        }))
      }
      throw error
    } finally {
      busy.current.delete(sessionId)
    }
  }, [accept])

  return { actions, statusError, start }
}
