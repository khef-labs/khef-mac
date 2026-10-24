import { useEffect, useRef, useState } from 'preact/hooks'
import { Check, Loader, Minimize2 } from 'lucide-preact'
import { compactAndLoadSummary, getCompactSummaryStatus, type CompactSummaryStatus } from '../../lib/api'
import styles from './CompactSummaryButton.module.css'

interface Props {
  sessionId: string
  snapshotId: string
  disabled?: boolean
  className?: string
  buttonClassName?: string
}

export function CompactSummaryButton({ sessionId, snapshotId, disabled, className, buttonClassName }: Props) {
  const [status, setStatus] = useState<CompactSummaryStatus | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const generation = useRef(0)
  const revision = useRef(0)
  const previousOperation = useRef<CompactSummaryStatus['operation']>(null)
  const refresh = useRef<() => Promise<void>>(async () => {})

  useEffect(() => {
    const current = ++generation.current
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    setStatus(null)
    setError(null)
    setSubmitting(false)
    previousOperation.current = null
    refresh.current = async () => {
      const requestRevision = revision.current
      try {
        const next = await getCompactSummaryStatus(sessionId)
        if (!stopped && current === generation.current && requestRevision === revision.current) {
          if (!next.operation && previousOperation.current && ['compacting', 'loading'].includes(previousOperation.current.phase)) {
            setStatus({ operation: null, available: false, reason: 'Check the terminal before restarting this action.' })
            setError('Operation tracking was interrupted. Check the terminal before retrying.')
            return
          }
          previousOperation.current = next.operation
          setStatus(next)
        }
      } catch {
        if (!stopped && current === generation.current) {
          setStatus(null)
          setError('Could not check the session. Reconnect before trying again.')
        }
      }
    }
    const poll = async () => {
      await refresh.current()
      if (!stopped) timer = setTimeout(() => { void poll() }, 2000)
    }
    void poll()
    return () => { stopped = true; generation.current++; clearTimeout(timer) }
  }, [sessionId])

  const operation = status?.operation
  const running = operation?.phase === 'compacting' || operation?.phase === 'loading'
  const ready = operation?.phase === 'ready' && operation.snapshot_id === snapshotId
  const failure = error ?? (operation?.phase === 'failed' ? operation.error : null)

  const start = async () => {
    if (submitting || running || disabled || !status?.available) return
    const current = generation.current
    revision.current++
    setSubmitting(true)
    setError(null)
    try {
      const result = await compactAndLoadSummary(sessionId, snapshotId)
      if (current === generation.current) {
        previousOperation.current = result.operation
        setStatus({ operation: result.operation, available: false, reason: null })
      }
    } catch (err) {
      if (current === generation.current) setError((err as Error).message || 'Could not start compaction.')
    } finally {
      if (current === generation.current) setSubmitting(false)
    }
  }

  return (
    <span class={`${styles.control}${className ? ` ${className}` : ''}`}>
      <button
        type="button"
          class={buttonClassName ?? styles.button}
        onClick={() => { void start() }}
        disabled={disabled || submitting || running || !status?.available}
        title={status?.reason ?? 'Compact this session, then load the saved summary. Requires an empty terminal prompt.'}
        data-testid="compact-summary-button"
      >
        {submitting || running ? <Loader size={12} class={styles.spinning} /> : ready ? <Check size={12} /> : <Minimize2 size={12} />}
        {operation?.waiting_for_input ? 'Waiting for empty prompt…' : submitting || operation?.phase === 'compacting' ? 'Compacting…' : operation?.phase === 'loading' ? 'Loading summary…' : 'Compact & Load Summary'}
      </button>
      {ready && <span role="status" class={styles.status}>Ready</span>}
      {failure && <span role="alert" class={styles.error}>{failure}</span>}
    </span>
  )
}
