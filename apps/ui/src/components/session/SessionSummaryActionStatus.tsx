import type { SessionSummaryAction } from '../../lib/api'
import styles from './SessionSummaryActionStatus.module.css'

const labels: Record<SessionSummaryAction['phase'], string> = {
  starting: 'Starting…', queued: 'Queued', summarizing: 'Summarizing…',
  summarized: 'Summarized', compacting: 'Compacting…', loading: 'Loading…',
  ready: 'Ready', failed: 'Failed',
}

export function SessionSummaryActionStatus({ action, hasSummary, hasDescription, error }: {
  action?: SessionSummaryAction
  hasSummary?: boolean
  hasDescription?: boolean
  error?: string | null
}) {
  const label = error ? 'Status unavailable' : action?.waiting_for_input && action.phase !== 'failed' ? 'Waiting for empty prompt…'
    : action ? labels[action.phase] : hasSummary ? 'Summarized' : hasDescription ? 'Described' : 'No summary'
  return (
    <span
      role="status"
      class={styles.status}
      data-testid="session-row--summary-status"
      data-phase={error ? 'unknown' : action?.phase ?? 'idle'}
      title={error ?? action?.error ?? (action?.job_id ? 'Summary job: ' + action.job_id : label)}
    >
      {label}
    </span>
  )
}
