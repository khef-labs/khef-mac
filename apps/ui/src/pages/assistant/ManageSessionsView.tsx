import { useState, useEffect, useCallback, useMemo, useRef } from 'preact/hooks'
import { useLocation } from 'wouter-preact'
import { RefreshCw, Trash2, Sparkles, Square, Search, X, ArrowUp, ArrowDown } from 'lucide-preact'
import clsx from 'clsx'
import { getSyncedSessions, bulkDeleteSessions, createKdagJob, runKdagJob, getKdagJob } from '../../lib/api'
import { formatBytes, formatRelativeTime } from '../../lib/format'
import type { SyncedSession } from '../../types'
import { ConfirmModal, useToast } from '../../components/ui'
import { useDebounce } from '../../hooks'
import styles from './ManageSessionsView.module.css'

interface Props {
  handle: string
}

const PAGE_SIZE = 100
const SUMMARIZE_CONCURRENCY = 2
const JOB_POLL_INTERVAL_MS = 4000
const JOB_POLL_TIMEOUT_MS = 5 * 60 * 1000

type SummarizeState = 'queued' | 'running' | 'done' | 'failed'

type SortField = 'name' | 'project' | 'message_count' | 'started_at'
type SortDir = 'asc' | 'desc'

/** Text columns read best A-Z first; counts and dates read best largest first. */
const DEFAULT_SORT_DIR: Record<SortField, SortDir> = {
  name: 'asc',
  project: 'asc',
  message_count: 'desc',
  started_at: 'desc',
}

/**
 * Decide whether a filter string is a session UUID fragment or free text.
 *
 * Session UUIDs are hex + dashes, so a short pure-hex word (e.g. "add",
 * "beef") is ambiguous with a nickname. Names are the common case here, so
 * only treat input as a UUID once it is long enough to be unlikely as a
 * nickname, or once it contains a dash (which nicknames never do).
 */
function isUuidFragment(value: string): boolean {
  if (!/^[0-9a-f-]+$/i.test(value)) return false
  return value.includes('-') || value.length >= 8
}

interface SortHeaderProps {
  field: SortField
  label: string
  class?: string
  sort: { field: SortField; dir: SortDir }
  onSort: (field: SortField) => void
}

/** Clickable column header that shows and toggles the active sort */
function SortHeader({ field, label, class: className, sort, onSort }: SortHeaderProps) {
  const active = sort.field === field
  return (
    <button
      type="button"
      class={clsx(styles.sortHeader, className, active && styles.sortHeaderActive)}
      onClick={() => onSort(field)}
      aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
      title={`Sort by ${label.toLowerCase()}`}
      data-testid={`manage-view--sort-${field}`}
    >
      {label}
      {active && (sort.dir === 'asc' ? <ArrowUp size={10} /> : <ArrowDown size={10} />)}
    </button>
  )
}

/** Poll a kdag job until its latest run reaches a terminal status */
async function waitForJob(jobId: string): Promise<'completed' | 'failed'> {
  const deadline = Date.now() + JOB_POLL_TIMEOUT_MS
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, JOB_POLL_INTERVAL_MS))
    try {
      const { runs } = await getKdagJob(jobId)
      const latest = runs?.[0]
      if (latest?.status === 'completed') return 'completed'
      if (latest?.status === 'failed') return 'failed'
    } catch {
      // Transient fetch error — keep polling until the deadline
    }
  }
  return 'failed'
}

export function ManageSessionsView({ handle }: Props) {
  const { showToast } = useToast()
  const [, setLocation] = useLocation()

  const [sessions, setSessions] = useState<SyncedSession[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(true)
  const [offset, setOffset] = useState(0)

  // Filter chips
  const [noSummary, setNoSummary] = useState(false)
  const [noNickname, setNoNickname] = useState(false)
  const [stubsOnly, setStubsOnly] = useState(false)
  const [projectFilter, setProjectFilter] = useState('')
  const [nameFilter, setNameFilter] = useState('')
  const debouncedName = useDebounce(nameFilter, 300)

  // Sorting (server-side — the list is paginated, so sorting the loaded page
  // alone would only reorder the current 100 rows)
  const [sort, setSort] = useState<{ field: SortField; dir: SortDir }>({ field: 'started_at', dir: 'desc' })

  // Selection (keyed by DB row id)
  const [selected, setSelected] = useState<Set<string>>(new Set())

  // Bulk delete
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [deleting, setDeleting] = useState(false)

  // Summarize backfill
  const [summarizeStates, setSummarizeStates] = useState<Record<string, SummarizeState>>({})
  const [summarizing, setSummarizing] = useState(false)
  const cancelRef = useRef(false)

  const loadSessions = useCallback((opts?: { keepSelection?: boolean }) => {
    setLoading(true)
    const params: Parameters<typeof getSyncedSessions>[0] = {
      assistant: handle,
      limit: PAGE_SIZE,
      offset,
      sort: sort.field,
      order: sort.dir,
    }
    if (noSummary) params.no_summary = true
    if (noNickname) params.no_nickname = true
    if (stubsOnly) params.max_messages = 2
    if (projectFilter) params.project = projectFilter
    const trimmedName = debouncedName.trim()
    if (trimmedName) {
      // session_id matches UUID prefix/suffix; name_q matches the session's
      // own name/nickname only (not summary text, which would let a session
      // match just for mentioning the term).
      if (isUuidFragment(trimmedName)) params.session_id = trimmedName
      else params.name_q = trimmedName
    }
    return getSyncedSessions(params)
      .then((data) => {
        setSessions(data.sessions || [])
        setTotal(data.pagination?.total || 0)
        if (!opts?.keepSelection) setSelected(new Set())
      })
      .catch(() => showToast('Failed to load sessions'))
      .finally(() => setLoading(false))
  }, [handle, offset, noSummary, noNickname, stubsOnly, projectFilter, debouncedName, sort, showToast])

  useEffect(() => {
    loadSessions()
  }, [loadSessions])

  // Reset paging when filters change
  useEffect(() => {
    setOffset(0)
  }, [noSummary, noNickname, stubsOnly, projectFilter, debouncedName, sort, handle])

  const projectNames = useMemo(() => {
    const names = new Set<string>()
    for (const s of sessions) {
      const name = s.project?.handle || s.project?.name
      if (name) names.add(name)
    }
    return [...names].sort()
  }, [sessions])

  const allVisibleSelected = sessions.length > 0 && sessions.every(s => selected.has(s.id))

  const toggleSelectAll = useCallback(() => {
    setSelected(prev => {
      if (sessions.every(s => prev.has(s.id))) return new Set()
      return new Set(sessions.map(s => s.id))
    })
  }, [sessions])

  const toggleSelect = useCallback((id: string) => {
    setSelected(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  /** Toggle direction when re-clicking the active column, else adopt its default */
  const toggleSort = useCallback((field: SortField) => {
    setSort(prev => prev.field === field
      ? { field, dir: prev.dir === 'asc' ? 'desc' : 'asc' }
      : { field, dir: DEFAULT_SORT_DIR[field] })
  }, [])

  /**
   * Navigate when a row is clicked. Skips clicks that already mean something
   * else: the checkbox toggles selection, the name link navigates on its own,
   * and modified clicks / text drags should not steal the browser's behavior.
   */
  const handleRowClick = useCallback((e: MouseEvent, sessionRowId: string) => {
    if (e.defaultPrevented) return
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    const target = e.target as HTMLElement | null
    if (target?.closest('input, a, button')) return
    // Ignore click-and-drag text selection within the row
    if (window.getSelection()?.toString()) return
    setLocation(`/sessions/${sessionRowId}`)
  }, [setLocation])

  const handleBulkDelete = useCallback(async () => {
    const targets = sessions.filter(s => selected.has(s.id))
    if (targets.length === 0) return
    setDeleting(true)
    try {
      const result = await bulkDeleteSessions(handle, {
        sessionIds: targets.map(s => s.session_id),
      })
      setConfirmDelete(false)
      // Old sessions may have no JSONL file left on disk, so the DB row
      // count is the meaningful "sessions removed" number.
      const removed = Math.max(result.deleted, result.db_deleted ?? 0)
      const freed = result.freed_bytes > 0 ? ` (${formatBytes(result.freed_bytes)} freed)` : ''
      showToast(`Deleted ${removed} session${removed === 1 ? '' : 's'}${freed}`)
      await loadSessions()
    } catch {
      showToast('Failed to delete sessions')
      setConfirmDelete(false)
    } finally {
      setDeleting(false)
    }
  }, [sessions, selected, handle, showToast, loadSessions])

  /** Refresh a single row's summary after its describe job completes */
  const refreshRowSummary = useCallback(async (fileUuid: string) => {
    try {
      const data = await getSyncedSessions({ assistant: handle, session_id: fileUuid, limit: 1 })
      const fresh = data.sessions?.[0]
      if (fresh?.summary) {
        setSessions(prev => prev.map(s => s.session_id === fileUuid ? { ...s, summary: fresh.summary } : s))
      }
    } catch {
      // Row keeps its "done" state; the next reload will pick up the label
    }
  }, [handle])

  const handleSummarize = useCallback(async () => {
    // Selected rows if any, otherwise every visible row without a summary
    const pool = selected.size > 0
      ? sessions.filter(s => selected.has(s.id))
      : sessions.filter(s => !s.summary)
    const targets = pool.filter(s => {
      const state = summarizeStates[s.id]
      return state !== 'running' && state !== 'queued' && state !== 'done'
    })
    if (targets.length === 0) return

    cancelRef.current = false
    setSummarizing(true)
    setSummarizeStates(prev => {
      const next = { ...prev }
      for (const s of targets) next[s.id] = 'queued'
      return next
    })

    const queue = [...targets]
    const worker = async () => {
      while (queue.length > 0) {
        if (cancelRef.current) {
          // Drain the queue back to an idle state
          const remaining = queue.splice(0, queue.length)
          setSummarizeStates(prev => {
            const next = { ...prev }
            for (const s of remaining) delete next[s.id]
            return next
          })
          return
        }
        const session = queue.shift()!
        setSummarizeStates(prev => ({ ...prev, [session.id]: 'running' }))
        try {
          const { job } = await createKdagJob({
            definition_key: 'describe-session',
            inputs: { session_id: session.session_id },
          })
          await runKdagJob(job.id)
          const outcome = await waitForJob(job.id)
          setSummarizeStates(prev => ({ ...prev, [session.id]: outcome === 'completed' ? 'done' : 'failed' }))
          if (outcome === 'completed') await refreshRowSummary(session.session_id)
        } catch {
          setSummarizeStates(prev => ({ ...prev, [session.id]: 'failed' }))
        }
      }
    }

    await Promise.all(Array.from({ length: Math.min(SUMMARIZE_CONCURRENCY, targets.length) }, () => worker()))
    setSummarizing(false)
    if (!cancelRef.current) showToast('Summary backfill finished')
  }, [sessions, selected, summarizeStates, refreshRowSummary, showToast])

  const handleStopSummarize = useCallback(() => {
    cancelRef.current = true
  }, [])

  const summarizeProgress = useMemo(() => {
    const states = Object.values(summarizeStates)
    const done = states.filter(s => s === 'done' || s === 'failed').length
    const pending = states.filter(s => s === 'queued' || s === 'running').length
    return { done, pending, total: done + pending }
  }, [summarizeStates])

  const hasPrev = offset > 0
  const hasNext = offset + PAGE_SIZE < total

  const summarizeTargetCount = selected.size > 0
    ? selected.size
    : sessions.filter(s => !s.summary).length

  return (
    <div class={styles.root}>
      <div class={styles.toolbar}>
        <div class={styles.chips}>
          <button
            class={clsx(styles.chip, noSummary && styles.chipActive)}
            onClick={() => setNoSummary(v => !v)}
            data-testid="manage-view--chip-no-summary"
          >
            No summary
          </button>
          <button
            class={clsx(styles.chip, noNickname && styles.chipActive)}
            onClick={() => setNoNickname(v => !v)}
            data-testid="manage-view--chip-no-name"
          >
            No name
          </button>
          <button
            class={clsx(styles.chip, stubsOnly && styles.chipActive)}
            onClick={() => setStubsOnly(v => !v)}
            data-testid="manage-view--chip-stubs"
            title="Sessions with 2 or fewer messages"
          >
            Stubs &le;2 msgs
          </button>
        </div>
        <div class={styles.filterWrapper}>
          <Search size={13} class={styles.filterIcon} />
          <input
            type="text"
            class={styles.filterInput}
            placeholder="Filter by name or UUID..."
            value={nameFilter}
            onInput={(e) => setNameFilter((e.target as HTMLInputElement).value)}
            data-testid="manage-view--filter-name"
          />
          {nameFilter && (
            <button
              class={styles.filterClear}
              onClick={() => setNameFilter('')}
              title="Clear filter"
              data-testid="manage-view--filter-clear"
            >
              <X size={12} />
            </button>
          )}
        </div>
        <select
          class={styles.projectSelect}
          value={projectFilter}
          onChange={(e) => setProjectFilter((e.target as HTMLSelectElement).value)}
        >
          <option value="">All projects</option>
          {projectNames.map(name => (
            <option key={name} value={name}>{name}</option>
          ))}
        </select>
        <button class={styles.iconBtn} onClick={() => loadSessions()} title="Refresh" disabled={loading}>
          <RefreshCw size={13} class={loading ? styles.spinning : undefined} />
        </button>
        <span class={styles.resultCount} data-testid="manage-view--count">{total} sessions</span>
      </div>

      <div class={styles.footer}>
        <div class={styles.footerActions}>
          <button
            class={styles.dangerBtn}
            disabled={selected.size === 0 || deleting || summarizing}
            onClick={() => setConfirmDelete(true)}
            data-testid="manage-view--delete-selected"
          >
            <Trash2 size={13} /> Delete selected{selected.size > 0 ? ` (${selected.size})` : ''}
          </button>
          {summarizing ? (
            <button class={styles.actionBtn} onClick={handleStopSummarize} data-testid="manage-view--stop-summarize">
              <Square size={13} /> Stop ({summarizeProgress.done}/{summarizeProgress.total})
            </button>
          ) : (
            <button
              class={styles.actionBtn}
              disabled={summarizeTargetCount === 0 || deleting}
              onClick={handleSummarize}
              data-testid="manage-view--summarize"
              title="Runs a describe-session job per session to generate its summary label"
            >
              <Sparkles size={13} /> Summarize {selected.size > 0 ? `selected (${selected.size})` : `all in view (${summarizeTargetCount})`}
            </button>
          )}
          {summarizing && (
            <span class={styles.progressNote}>Keep this tab open — jobs run {SUMMARIZE_CONCURRENCY} at a time</span>
          )}
        </div>
        <div class={styles.pager}>
          <button class={styles.pageBtn} disabled={!hasPrev} onClick={() => setOffset(o => Math.max(0, o - PAGE_SIZE))}>
            &larr;
          </button>
          <span class={styles.pageInfo}>
            {total === 0 ? '0' : `${offset + 1}-${Math.min(offset + PAGE_SIZE, total)}`} of {total}
          </span>
          <button class={styles.pageBtn} disabled={!hasNext} onClick={() => setOffset(o => o + PAGE_SIZE)}>
            &rarr;
          </button>
        </div>
      </div>

      {loading && sessions.length === 0 ? (
        <div class={styles.loading}>Loading sessions...</div>
      ) : sessions.length === 0 ? (
        <div class={styles.empty}>No sessions match these filters.</div>
      ) : (
        <div class={styles.table} data-testid="manage-view--table">
          <div class={styles.headerRow}>
            <input
              type="checkbox"
              class={styles.checkbox}
              checked={allVisibleSelected}
              onChange={toggleSelectAll}
              data-testid="manage-view--select-all"
            />
            <SortHeader field="name" label="Name" class={styles.colName} sort={sort} onSort={toggleSort} />
            <SortHeader field="project" label="Project" class={styles.colProject} sort={sort} onSort={toggleSort} />
            <span class={styles.colSummary}>Summary</span>
            <SortHeader field="message_count" label="Msgs" class={styles.colMsgs} sort={sort} onSort={toggleSort} />
            <SortHeader field="started_at" label="Started" class={styles.colTime} sort={sort} onSort={toggleSort} />
          </div>
          {sessions.map(session => {
            const state = summarizeStates[session.id]
            return (
              <div
                key={session.id}
                class={clsx(styles.row, styles.rowClickable, selected.has(session.id) && styles.rowSelected)}
                data-testid={`manage-row--${session.id}`}
                onClick={(e) => handleRowClick(e, session.id)}
              >
                <input
                  type="checkbox"
                  class={styles.checkbox}
                  checked={selected.has(session.id)}
                  onChange={() => toggleSelect(session.id)}
                />
                <a
                  class={clsx(styles.colName, !session.nickname && styles.anonName)}
                  href={`/sessions/${session.id}`}
                  onClick={(e) => { e.preventDefault(); setLocation(`/sessions/${session.id}`) }}
                >
                  {session.nickname || session.session_id.slice(0, 8)}
                </a>
                <span class={styles.colProject}>
                  {session.project?.display_name || session.project?.name || session.project?.handle || '—'}
                </span>
                <span class={clsx(styles.colSummary, !session.summary && !state && styles.summaryEmpty)}>
                  {state === 'queued' && <span class={styles.stateQueued}>Queued...</span>}
                  {state === 'running' && <span class={styles.stateRunning}>Summarizing...</span>}
                  {state === 'failed' && <span class={styles.stateFailed}>Failed</span>}
                  {(!state || state === 'done') && (session.summary || 'No summary')}
                </span>
                <span class={styles.colMsgs}>{session.message_count ?? 0}</span>
                <span class={styles.colTime}>
                  {session.started_at ? formatRelativeTime(session.started_at) : ''}
                </span>
              </div>
            )
          })}
        </div>
      )}

      {confirmDelete && (
        <ConfirmModal
          title="Delete Sessions"
          message={`Delete ${selected.size} session${selected.size === 1 ? '' : 's'}? This removes the transcript files and synced records. This cannot be undone.`}
          confirmLabel={deleting ? 'Deleting...' : 'Delete'}
          variant="danger"
          onConfirm={handleBulkDelete}
          onCancel={() => setConfirmDelete(false)}
        />
      )}
    </div>
  )
}
