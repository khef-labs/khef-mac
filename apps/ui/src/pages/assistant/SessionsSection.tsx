import { SessionModelLabel } from '../../components/session/SessionModelLabel'
import { useState, useEffect, useCallback, useMemo, useRef } from 'preact/hooks'
import { Link, useLocation } from 'wouter-preact'
import { Search, X, Trash2, AlignLeft, EyeOff, Flag } from 'lucide-preact'
import clsx from 'clsx'
import { getSessionProjects, getSessionSyncStatus, getSyncedSessions, getActiveSessions, bulkDeleteSessions, createKdagJob, runKdagJob, getSessionSummary, getSessionSummaryActionAvailability } from '../../lib/api'
import { formatBytes, formatRelativeTime } from '../../lib/format'
import { setSessionNavContext } from '../../lib/sessionNavContext'
import type { SessionProject, SessionSyncStatus, ActiveSession, SyncedSession, SessionSummary } from '../../types'
import { cardStyles, ConfirmModal, useToast } from '../../components/ui'
import { SessionContextMenu } from '../../components/shared/SessionContextMenu'
import { SessionSummaryActionStatus } from '../../components/session/SessionSummaryActionStatus'
import { isSummaryActionRunning, useSessionSummaryActions } from '../../hooks/useSessionSummaryActions'
import { useDebounce } from '../../hooks'
import { getContextUsageLevel } from '../../lib/contextUsage'
import styles from './SessionsSection.module.css'

// Room the peek needs below a marker before it opens downward. The panel is
// bounded: its body clamps to ~6 lines (115px measured) and a long description
// adds ~96px, so ~270px is the worst case. Below this it opens upward instead.
const PEEK_CLEARANCE_PX = 280

function LedTeams({ teams }: { teams?: Array<{ id: string; name: string }> }) {
  if (!teams?.length) return null
  const label = `Leads: ${teams.map(team => team.name).join(', ')}`
  const visible = teams.length > 2 ? teams.slice(0, 1) : teams
  return (
    <span class={styles.ledTeams} role="group" aria-label={label} title={label}>
      {visible.map(team => (
        <span key={team.id} class={styles.leadTag}>
          <Flag size={10} aria-hidden="true" />
          <span class={styles.leadTagName}>{team.name}</span>
        </span>
      ))}
      {teams.length > 2 && <span class={clsx(styles.leadTag, styles.leadMore)}>+{teams.length - 1}</span>}
    </span>
  )
}

interface Props {
  handle: string
  initialProjectFilter?: string
}



/** Map model ID to max context window size in tokens */


const GROUP_PAGE_SIZE = 10

type SortField = 'name' | 'updated'
type SortDir = 'asc' | 'desc'

function isLowSignalSession(session: { id: string; nickname?: string | null }): boolean {
  return !session.nickname || /^agent-/i.test(session.nickname) || /^agent-/i.test(session.id)
}


/** Context tokens used by an active session, 0 when unknown (sorts last on desc) */


interface ProjectGroup {
  name: string
  projectId: string | null
  sessions: SyncedSession[]
  newestAt: number // timestamp for sorting
}

// Presence heartbeats and metadata writes are not transcript updates.
function transcriptUpdatedAt(transcript?: { ended_at?: string | null; started_at?: string | null } | null) {
  return transcript?.ended_at || transcript?.started_at || null
}

function TranscriptUpdatedTime({ transcript }: { transcript?: { ended_at?: string | null; started_at?: string | null } | null }) {
  const timestamp = transcriptUpdatedAt(transcript)
  if (!timestamp) {
    return <span data-testid="session-row--updated" title="Transcript activity has not been synced yet">—</span>
  }
  return (
    <time
      data-testid="session-row--updated"
      dateTime={timestamp}
      title={`Latest synced transcript activity: ${new Date(timestamp).toLocaleString()}`}
    >
      {formatRelativeTime(timestamp)}
    </time>
  )
}

function groupByProject(sessions: SyncedSession[]): ProjectGroup[] {
  const map = new Map<string, ProjectGroup>()
  for (const s of sessions) {
    const key = s.project?.handle || s.project?.name || 'unknown'
    let group = map.get(key)
    if (!group) {
      const displayName = s.project?.display_name || s.project?.name || key
      group = { name: displayName, projectId: s.project?.id || null, sessions: [], newestAt: 0 }
      map.set(key, group)
    }
    group.sessions.push(s)
    const updated = transcriptUpdatedAt(s)
    const ts = updated ? new Date(updated).getTime() : 0
    if (ts > group.newestAt) group.newestAt = ts
  }
  return [...map.values()]
}

function sortGroups(
  groups: ProjectGroup[],
  field: SortField,
  dir: SortDir,
  activeIds: Set<string>
): ProjectGroup[] {
  return [...groups].sort((a, b) => {
    // Groups containing any active session float to top
    const aHasActive = a.sessions.some(s => activeIds.has(s.id))
    const bHasActive = b.sessions.some(s => activeIds.has(s.id))
    if (aHasActive !== bHasActive) return aHasActive ? -1 : 1

    const cmp = field === 'name'
      ? a.name.localeCompare(b.name)
      : a.newestAt - b.newestAt
    return dir === 'desc' ? -cmp : cmp
  })
}

function sortSessions(
  sessions: SyncedSession[],
  field: SortField,
  dir: SortDir,
  activeIds: Set<string>
): SyncedSession[] {
  return [...sessions].sort((a, b) => {
    // Active sessions always come first regardless of sort
    const aActive = activeIds.has(a.id)
    const bActive = activeIds.has(b.id)
    if (aActive !== bActive) return aActive ? -1 : 1

    let cmp: number
    if (field === 'name') {
      const aN = a.nickname || '\uffff'
      const bN = b.nickname || '\uffff'
      cmp = aN.localeCompare(bN)
    } else {
      const aTime = transcriptUpdatedAt(a)
      const bTime = transcriptUpdatedAt(b)
      const aT = aTime ? new Date(aTime).getTime() : 0
      const bT = bTime ? new Date(bTime).getTime() : 0
      cmp = aT - bT
    }
    return dir === 'desc' ? -cmp : cmp
  })
}

export function SessionsSection({ handle, initialProjectFilter = '' }: Props) {
  const { showToast } = useToast()
  const [, setLocation] = useLocation()
  const [isLoading, setIsLoading] = useState(true)

  // Search
  const [searchQuery, setSearchQuery] = useState('')
  const debouncedQuery = useDebounce(searchQuery, 300)

  // Filters
  const [projectFilter, setProjectFilter] = useState<string>(initialProjectFilter)
  const [hideAgentSessions, setHideAgentSessions] = useState(true)

  // Active sessions
  const [activeSessions, setActiveSessions] = useState<ActiveSession[]>([])
  const [contextMenu, setContextMenu] = useState<{ sessionId: string; nickname?: string; position: { x: number; y: number } } | null>(null)

  // Recent sessions
  const [recentSessions, setRecentSessions] = useState<SyncedSession[]>([])
  const [recentTotal, setRecentTotal] = useState(0)
  const [recentLoading, setRecentLoading] = useState(true)

  // Sort state
  // Project group ordering is fixed; the single sort select drives sessions.
  const [projectSort] = useState<{ field: SortField; dir: SortDir }>({ field: 'updated', dir: 'desc' })
  const [sessionSort, setSessionSort] = useState<{ field: SortField; dir: SortDir }>({ field: 'updated', dir: 'desc' })

  // Per-project pagination (keyed by project handle/name)
  const [groupPages, setGroupPages] = useState<Record<string, number>>({})

  // Summary marker + peek. `peek` is the row whose panel is open; `pinned` marks
  // a click-opened panel that survives mouseleave. Snapshots are cached per
  // session id for the page's lifetime so re-hovering never refetches; the short
  // description needs no fetch because it already rides on the list row.
  const [hasSummaryOnly, setHasSummaryOnly] = useState(false)
  const [peek, setPeek] = useState<{ sessionId: string; pinned: boolean; up: boolean } | null>(null)
  const [summaries, setSummaries] = useState<Map<string, SessionSummary | 'loading' | null>>(new Map())

  const { actions: summaryActions, statusError, start: startSummaryAction } = useSessionSummaryActions(action => {
    setSummaries(previous => {
      const next = new Map(previous)
      next.delete(action.session_id)
      return next
    })
    setRecentSessions(previous => previous.map(session => session.id === action.session_id
      ? { ...session, has_summary: true, summary_updated_at: new Date().toISOString() }
      : session))
    setActiveSessions(previous => previous.map(session => session.id === action.session_id
      ? { ...session, summary_updated_at: new Date().toISOString() }
      : session))
  })

  const handleSummarize = async (sessionId: string, compact: boolean) => {
    if (isSummaryActionRunning(summaryActions[sessionId])) return
    try {
      await startSummaryAction(sessionId, handle, compact)
      showToast(compact ? 'Summary, compact, and load started' : 'Summary started')
    } catch (error) {
      showToast((error as Error).message || 'Could not start summary')
    }
  }

  // Load active sessions
  useEffect(() => {
    let mounted = true
    setIsLoading(true)
    getActiveSessions({ status: 'active', assistant: handle })
      .then((activeData) => {
        if (!mounted) return
        setActiveSessions(activeData.sessions || [])
      })
      .catch(() => {})
      .finally(() => { if (mounted) setIsLoading(false) })
    return () => { mounted = false }
  }, [handle])

  // Load recent sessions (project filter + content search are server-side)
  useEffect(() => {
    let mounted = true
    setRecentLoading(true)
    const params: Parameters<typeof getSyncedSessions>[0] = {
      assistant: handle,
      limit: 100,
      sort: 'ended_at',
      order: 'desc',
    }
    if (projectFilter) {
      params.project = projectFilter
    }
    if (debouncedQuery.length >= 2) {
      // One field, one scope: meta_q already spans name, nickname, summary label
      // and project, which is what the redesign's single search box promises.
      params.meta_q = debouncedQuery
    }
    if (hasSummaryOnly) {
      params.has_summary = true
    }
    getSyncedSessions(params)
      .then((data) => {
        if (!mounted) return
        setRecentSessions(data.sessions || [])
        setRecentTotal(data.pagination?.total || 0)
      })
      .catch(() => {})
      .finally(() => { if (mounted) setRecentLoading(false) })
    return () => { mounted = false }
  }, [handle, projectFilter, debouncedQuery, hasSummaryOnly])

  const activeSessionIds = useMemo(
    () => new Set(activeSessions.flatMap(s => [s.id, s.transcript?.synced_session_id].filter(Boolean) as string[])),
    [activeSessions]
  )

  const visibleActiveSessions = useMemo(
    () => activeSessions
      .filter(session => !hideAgentSessions || !isLowSignalSession(session))
      .sort((a, b) => (b.transcript?.context_window_tokens ?? 0) - (a.transcript?.context_window_tokens ?? 0)),
    [activeSessions, hideAgentSessions]
  )

  // Search modes and the name filter are server-side. The two local filters
  // remove live rows (shown together above) and background-agent transcripts.
  const filteredRecent = useMemo(
    () => recentSessions.filter(session =>
      !activeSessionIds.has(session.id) &&
      (!hideAgentSessions || !isLowSignalSession(session))
    ),
    [recentSessions, activeSessionIds, hideAgentSessions]
  )

  const allProjectNames = useMemo(() => {
    const names = new Set<string>()
    for (const s of recentSessions) {
      const name = s.project?.handle || s.project?.name
      if (name) names.add(name)
    }
    return [...names].sort()
  }, [recentSessions])

  // Group and sort recent sessions
  const sortedGroups = useMemo(() => {
    const groups = groupByProject(filteredRecent)
    const sorted = sortGroups(groups, projectSort.field, projectSort.dir, activeSessionIds)
    return sorted.map(g => ({
      ...g,
      sessions: sortSessions(g.sessions, sessionSort.field, sessionSort.dir, activeSessionIds),
    }))
  }, [filteredRecent, projectSort, sessionSort, activeSessionIds])

  // All visible session IDs (flattened from sorted groups) for nav context
  const visibleSessionIds = useMemo(() => {
    return sortedGroups.flatMap(g => g.sessions.map(s => String(s.id)))
  }, [sortedGroups])

  const visibleActiveSessionIds = useMemo(
    () => visibleActiveSessions.map(session => session.transcript?.synced_session_id || session.id),
    [visibleActiveSessions]
  )



  // Fetch a snapshot once per session and cache it. 'loading' marks a request in
  // flight; null is a completed fetch that found nothing. Both are cache hits,
  // so neither retriggers on the next hover.
  const loadSummary = useCallback((sessionId: string) => {
    setSummaries(prev => {
      if (prev.has(sessionId)) return prev
      const next = new Map(prev)
      next.set(sessionId, 'loading')
      getSessionSummary(sessionId)
        .then(res => setSummaries(m => new Map(m).set(sessionId, res.summary ?? null)))
        .catch(() => setSummaries(m => new Map(m).set(sessionId, null)))
      return next
    })
  }, [])

  // Hover intent: open after 200ms, close 400ms after leaving. A pinned panel
  // (opened by click) ignores both.
  const enterTimer = useRef<number | null>(null)
  const leaveTimer = useRef<number | null>(null)

  const clearPeekTimers = useCallback(() => {
    if (enterTimer.current) { clearTimeout(enterTimer.current); enterTimer.current = null }
    if (leaveTimer.current) { clearTimeout(leaveTimer.current); leaveTimer.current = null }
  }, [])

  // Open upward when the panel would not fit below. Opening downward off the
  // bottom of the scroll container grows its scrollHeight, which shifts the
  // content under the cursor, drops the hover, and closes the panel — the page
  // then springs back and the whole cycle repeats as a flicker.
  const shouldOpenUp = (el: HTMLElement | null): boolean => {
    if (!el) return false
    // Walk to the nearest scrollable ancestor rather than matching a CSS-module
    // class from AppShell, which would break silently if that class is renamed.
    let scroller: HTMLElement | null = el.parentElement
    while (scroller) {
      const overflowY = getComputedStyle(scroller).overflowY
      if ((overflowY === 'auto' || overflowY === 'scroll') && scroller.scrollHeight > scroller.clientHeight) break
      scroller = scroller.parentElement
    }
    const limit = scroller ? scroller.getBoundingClientRect().bottom : window.innerHeight
    return el.getBoundingClientRect().bottom + PEEK_CLEARANCE_PX > limit
  }

  const handleMarkerEnter = useCallback((e: MouseEvent, sessionId: string, hasSnapshot: boolean) => {
    clearPeekTimers()
    const up = shouldOpenUp(e.currentTarget as HTMLElement)
    enterTimer.current = window.setTimeout(() => {
      if (hasSnapshot) loadSummary(sessionId)
      setPeek(prev => (prev?.pinned ? prev : { sessionId, pinned: false, up }))
    }, 200)
  }, [clearPeekTimers, loadSummary])

  const handleMarkerLeave = useCallback(() => {
    if (enterTimer.current) { clearTimeout(enterTimer.current); enterTimer.current = null }
    leaveTimer.current = window.setTimeout(() => {
      setPeek(prev => (prev?.pinned ? prev : null))
    }, 400)
  }, [])

  const handleMarkerClick = useCallback((e: MouseEvent, sessionId: string, hasSnapshot: boolean) => {
    // The marker sits inside the row anchor — never navigate from it.
    e.preventDefault()
    e.stopPropagation()
    clearPeekTimers()
    if (hasSnapshot) loadSummary(sessionId)
    const up = shouldOpenUp(e.currentTarget as HTMLElement)
    setPeek(prev => (prev?.sessionId === sessionId && prev.pinned ? null : { sessionId, pinned: true, up }))
  }, [clearPeekTimers, loadSummary])

  // Escape closes the peek; a click outside closes a pinned one.
  useEffect(() => {
    if (!peek) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { clearPeekTimers(); setPeek(null) }
    }
    const onDown = (e: MouseEvent) => {
      const el = e.target as HTMLElement | null
      if (el?.closest(`.${styles.summaryPeek}`) || el?.closest(`.${styles.summaryMarker}`)) return
      clearPeekTimers()
      setPeek(null)
    }
    document.addEventListener('keydown', onKey)
    document.addEventListener('mousedown', onDown)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('mousedown', onDown)
    }
  }, [peek, clearPeekTimers])

  useEffect(() => clearPeekTimers, [clearPeekTimers])

  const handleContextMenu = useCallback((e: MouseEvent, sessionId: string, nickname?: string) => {
    e.preventDefault()
    e.stopPropagation()
    setContextMenu({ sessionId, nickname, position: { x: e.clientX, y: e.clientY } })
  }, [])

  // Summary actions update the existing summary, so disable them when the
  // transcript has nothing new. A failed check leaves them enabled; the API
  // still rejects an empty update.
  const [summaryUnavailable, setSummaryUnavailable] = useState<{ sessionId: string; reason: string } | null>(null)
  const menuSessionId = contextMenu?.sessionId
  useEffect(() => {
    setSummaryUnavailable(null)
    if (!menuSessionId) return
    let mounted = true
    getSessionSummaryActionAvailability(menuSessionId, handle)
      .then(result => { if (mounted && !result.available) setSummaryUnavailable({ sessionId: menuSessionId, reason: result.reason }) })
      .catch(() => {})
    return () => { mounted = false }
  }, [menuSessionId, handle])

  const [deleteTarget, setDeleteTarget] = useState<SyncedSession | null>(null)

  const handleDeleteSession = useCallback(async () => {
    if (!deleteTarget) return
    try {
      await bulkDeleteSessions(handle, { sessionIds: [deleteTarget.id] })
      setDeleteTarget(null)
      // Remove from local state
      setRecentSessions(prev => prev.filter(s => s.id !== deleteTarget.id))
      setRecentTotal(prev => prev - 1)
      showToast('Session deleted')
    } catch {
      showToast('Failed to delete session')
      setDeleteTarget(null)
    }
  }, [deleteTarget, handle, showToast])

  const handleDescribe = useCallback(async (sessionId: string) => {
    try {
      const { job } = await createKdagJob({
        definition_key: 'describe-session',
        inputs: { session_id: sessionId },
      })
      await runKdagJob(job.id)
      showToast('Describe job started')
    } catch (err: any) {
      showToast(err?.message || 'Failed to start describe job')
    }
  }, [showToast])




  // Left/right arrow keys for per-group pagination on hovered project
  const [hoveredGroup, setHoveredGroup] = useState<string | null>(null)

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return
      if (!hoveredGroup) return
      const currentPage = groupPages[hoveredGroup] || 0
      const group = sortedGroups.find(g => (g.projectId || g.name) === hoveredGroup)
      if (!group) return
      const totalPages = Math.ceil(group.sessions.length / GROUP_PAGE_SIZE)

      if (e.key === 'ArrowLeft' && currentPage > 0) {
        e.preventDefault()
        setGroupPages(prev => ({ ...prev, [hoveredGroup]: currentPage - 1 }))
      } else if (e.key === 'ArrowRight' && currentPage < totalPages - 1) {
        e.preventDefault()
        setGroupPages(prev => ({ ...prev, [hoveredGroup]: currentPage + 1 }))
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [hoveredGroup, groupPages, sortedGroups])

  if (isLoading) {
    return <div class={styles.loading}>Loading sessions...</div>
  }

  const hasAnyData =
    recentLoading ||
    recentTotal > 0 ||
    activeSessions.length > 0 ||
    !!projectFilter ||
    !!searchQuery

  if (!hasAnyData) {
    return (
      <div class={styles.root}>
        <div class={styles.empty}>No sessions detected.</div>
      </div>
    )
  }

  return (
    <div class={styles.root}>
      {/* Session controls and compact row layout */}
      <div class={styles.recentSection}>
        {/* One control row replaces the former search bar, project select,
            name input and two sort button groups. */}
        <div class={styles.recentToolbar}>
          <div class={styles.searchInputWrapper}>
            <Search size={14} class={styles.searchIcon} />
            <input
              type="text"
              data-testid="sessions-section--name-filter"
              class={styles.searchInput}
              placeholder="Search sessions and summaries..."
              value={searchQuery}
              onInput={(e) => setSearchQuery((e.target as HTMLInputElement).value)}
            />
            {searchQuery && (
              <button class={styles.searchClear} onClick={() => setSearchQuery('')} title="Clear search">
                <X size={13} />
              </button>
            )}
          </div>

          <button
            type="button"
            data-testid="sessions-section--summarized-filter"
            class={clsx(styles.summarizedPill, hasSummaryOnly && styles.summarizedPillActive)}
            aria-pressed={hasSummaryOnly}
            title={hasSummaryOnly ? 'Show all sessions' : 'Only sessions with a summary'}
            onClick={() => setHasSummaryOnly(v => !v)}
          >
            <AlignLeft size={12} />
            Summarized
            {hasSummaryOnly && <span class={styles.summarizedCount}>{recentTotal}</span>}
          </button>

          <button
            type="button"
            data-testid="sessions-section--hide-agents-filter"
            class={clsx(styles.summarizedPill, hideAgentSessions && styles.summarizedPillActive)}
            aria-pressed={hideAgentSessions}
            title={hideAgentSessions ? 'Show background agent and unnamed sessions' : 'Hide background agent and unnamed sessions'}
            onClick={() => setHideAgentSessions(value => !value)}
          >
            <EyeOff size={12} />
            {hideAgentSessions ? 'Agents/unnamed hidden' : 'Agents/unnamed shown'}
          </button>

          <select
            class={styles.controlSelect}
            value={projectFilter}
            title="Filter by project"
            onChange={(e) => setProjectFilter((e.target as HTMLSelectElement).value)}
          >
            <option value="">All projects</option>
            {allProjectNames.map(name => (
              <option key={name} value={name}>{name}</option>
            ))}
          </select>

          <select
            class={styles.controlSelect}
            title="Sort sessions"
            value={`${sessionSort.field}:${sessionSort.dir}`}
            onChange={(e) => {
              const [field, dir] = (e.target as HTMLSelectElement).value.split(':')
              setSessionSort({ field: field as SortField, dir: dir as SortDir })
            }}
          >
            <option value="updated:desc">Updated &darr;</option>
            <option value="updated:asc">Updated &uarr;</option>
            <option value="name:asc">Name A&ndash;Z</option>
            <option value="name:desc">Name Z&ndash;A</option>
          </select>

          {(projectFilter || searchQuery || hasSummaryOnly || !hideAgentSessions) && (
            <button
              class={styles.clearFiltersBtn}
              onClick={() => {
                setProjectFilter('')
                setSearchQuery('')
                setHasSummaryOnly(false)
                setHideAgentSessions(true)
              }}
            >
              <X size={12} /> Clear
            </button>
          )}
        </div>

        {activeSessions.length > 0 && (
          <section class={styles.activeSessionsSection} data-testid="sessions-section--active">
            <div class={styles.activeSessionsHeader}>
              <span class={styles.activeSessionsTitle}>
                <span class={styles.activeDot} />
                Active sessions
              </span>
              <span class={styles.activeSessionsCount}>
                {visibleActiveSessions.length}
                {visibleActiveSessions.length !== activeSessions.length && ` of ${activeSessions.length}`}
              </span>
            </div>
            {visibleActiveSessions.length > 0 ? (
              <>
                <div class={styles.recentHeaderRow}>
                  <span />
                  <span>Session</span>
                  <span>Project</span>
                  <span>Status</span>
                  <span class={styles.numCell}>Msgs</span>
                  <span class={styles.numCell}>Context</span>
                  <span class={styles.numCell}>Baseline</span>
                  <span class={styles.numCell}>Updated</span>
                </div>
                <div class={styles.recentList}>
                  {visibleActiveSessions.map((session) => {
                    const sessionId = session.transcript?.synced_session_id || session.id
                    const handleClick = (event: MouseEvent) => {
                      event.preventDefault()
                      setSessionNavContext(
                        visibleActiveSessionIds,
                        sessionId,
                        `/assistants/${handle}/sessions`,
                        session.project?.id || ''
                      )
                      setLocation(`/sessions/${sessionId}`)
                    }
                    const contextTokens = session.transcript?.context_window_tokens
                    const contextLevel = getContextUsageLevel(contextTokens)
                    return (
                      <a
                        key={session.id}
                        href={`/sessions/${sessionId}`}
                        class={clsx(styles.recentRow, styles.recentRowActive)}
                        data-testid={`active-session--${session.id}`}
                        onClick={handleClick}
                        onContextMenu={(event: MouseEvent) => handleContextMenu(event, sessionId, session.nickname || undefined)}
                      >
                        <span class={styles.markerCell} />
                        <span class={styles.recentIdentity}>
                          <span class={styles.recentNameRow}>
                            <span class={clsx(styles.recentNick, !session.nickname && styles.recentNickAnon)}>
                              <span class={styles.recentActiveDot} title="Active session" />
                            <span class={styles.recentNickText}>{session.nickname || session.id.slice(0, 8)}</span>
                            </span>
                            <LedTeams teams={session.led_teams} />
                          </span>
                          <SessionModelLabel className={styles.recentModel} model={session.transcript?.current_model} effort={session.transcript?.reasoning_effort} />
                        </span>
                        <span class={styles.recentProject}>
                          {session.project?.display_name || session.project?.name || session.project?.handle || ''}
                        </span>
                        <SessionSummaryActionStatus action={summaryActions[sessionId]} hasSummary={!!session.summary_updated_at || !!recentSessions.find(row => row.id === sessionId)?.summary_updated_at} error={statusError} />
                        <span class={clsx(styles.recentMsgs, styles.numCell)}>
                          {session.transcript?.message_count ?? ''}
                          {session.transcript?.messages_since_compaction != null && (
                            <small class={styles.sinceCompaction} title="Messages since the latest compaction">
                              +{session.transcript.messages_since_compaction} since compact
                            </small>
                          )}
                        </span>
                        <span
                          class={clsx(
                            styles.recentContext,
                            styles.numCell,
                            !contextTokens && styles.numCellEmpty,
                            contextLevel === 'warning' && styles.contextWarning,
                            contextLevel === 'critical' && styles.contextCritical,
                          )}
                          data-testid="session-row--context"
                          data-context-level={contextLevel}
                        >
                          {contextTokens ? `${Math.round(contextTokens / 1000)}k` : '\u2014'}
                        </span>
                        <span class={clsx(styles.recentContext, styles.numCell, styles.numCellEmpty)}>—</span>
                        <span class={clsx(styles.recentTime, styles.numCell, styles.recentTimeActive)}>
                          <TranscriptUpdatedTime transcript={session.transcript} />
                        </span>
                      </a>
                    )
                  })}
                </div>
              </>
            ) : (
              <div class={styles.activeSessionsEmpty}>All active sessions are background agents or unnamed.</div>
            )}
          </section>
        )}

        {recentLoading && recentSessions.length === 0 && (
          <div class={styles.loading}>Summoning sessions...</div>
        )}

        {!recentLoading && sortedGroups.length === 0 && (
          <div class={styles.empty}>No sessions found.</div>
        )}

        {!recentLoading && sortedGroups.map((group) => {
          const groupKey = group.projectId || group.name
          const groupPage = groupPages[groupKey] || 0
          const totalInGroup = group.sessions.length
          const pageStart = groupPage * GROUP_PAGE_SIZE
          const pageEnd = Math.min(pageStart + GROUP_PAGE_SIZE, totalInGroup)
          const pagedSessions = group.sessions.slice(pageStart, pageEnd)
          const totalGroupPages = Math.ceil(totalInGroup / GROUP_PAGE_SIZE)
          const hasGroupPrev = groupPage > 0
          const hasGroupNext = groupPage < totalGroupPages - 1

          return (
          <div
            key={group.name}
            class={styles.recentGroup}
            onMouseEnter={() => setHoveredGroup(groupKey)}
            onMouseLeave={() => setHoveredGroup(prev => prev === groupKey ? null : prev)}
          >
            <div class={styles.recentGroupHeader}>
              <span class={styles.recentGroupName}>{group.name}</span>
              <div class={styles.recentGroupControls}>
                {totalGroupPages > 1 && (
                  <>
                    <button
                      class={styles.groupPageBtn}
                      disabled={!hasGroupPrev}
                      onClick={() => setGroupPages(prev => ({ ...prev, [groupKey]: groupPage - 1 }))}
                    >
                      &larr;
                    </button>
                    <span class={styles.groupPageInfo}>{pageStart + 1}-{pageEnd} of {totalInGroup}</span>
                    <button
                      class={styles.groupPageBtn}
                      disabled={!hasGroupNext}
                      onClick={() => setGroupPages(prev => ({ ...prev, [groupKey]: groupPage + 1 }))}
                    >
                      &rarr;
                    </button>
                  </>
                )}
                {totalGroupPages <= 1 && (
                  <span class={styles.recentGroupCount}>{totalInGroup}</span>
                )}
              </div>
            </div>
            {/* Column header — new. It is what lets the summary column go away
                without the numeric columns becoming unreadable. */}
            <div class={styles.recentHeaderRow}>
              <span />
              <span>Session</span>
              <span>Project</span>
              <span>Status</span>
              <span class={styles.numCell}>Msgs</span>
              <span class={styles.numCell}>Context</span>
              <span class={styles.numCell} title="Baseline: the window before any work in the current cycle (system prompt, rules, knowledge, tool schemas)">Baseline</span>
              <span class={styles.numCell}>Updated</span>
            </div>
            <div class={styles.recentList}>
              {pagedSessions.map((session) => {
                const handleClick = (e: MouseEvent) => {
                  e.preventDefault()
                  setSessionNavContext(visibleSessionIds, String(session.id), `/assistants/${handle}/sessions`, session.project?.id || '')
                  setLocation(`/sessions/${session.id}`)
                }
                const isActive = activeSessionIds.has(session.id)
                const isPeeking = peek?.sessionId === String(session.id)
                const cached = summaries.get(String(session.id))
                const isLoadingSummary = cached === 'loading'
                const snapshot = cached && cached !== 'loading' ? cached : null
                const contextTokens = session.context_window_tokens
                const baselineTokens = session.context_baseline_tokens
                const contextLevel = getContextUsageLevel(contextTokens)
                return (
                  <a
                    key={session.id}
                    href={`/sessions/${session.id}`}
                    class={clsx(styles.recentRow, isActive && styles.recentRowActive)}
                    data-testid={`session-card--${session.id}`}
                    onClick={handleClick}
                    onContextMenu={(e: MouseEvent) => handleContextMenu(e, session.id, session.nickname || undefined)}
                  >
                    <span class={styles.markerCell}>
                      {session.has_summary && (
                        <button
                          type="button"
                          data-testid="session-row--summary-marker"
                          class={styles.summaryMarker}
                          title={session.summary_updated_at ? 'Has a summary' : 'Has a description'}
                          aria-label="Peek at this session's summary"
                          aria-expanded={isPeeking}
                          onClick={(e: MouseEvent) => handleMarkerClick(e, String(session.id), !!session.summary_updated_at)}
                          onMouseEnter={(e: MouseEvent) => handleMarkerEnter(e, String(session.id), !!session.summary_updated_at)}
                          onMouseLeave={handleMarkerLeave}
                        >
                          <AlignLeft size={13} />
                        </button>
                      )}
                    </span>
                    <span class={styles.recentIdentity}>
                      <span class={styles.recentNameRow}>
                        <span class={clsx(styles.recentNick, !session.nickname && styles.recentNickAnon)}>
                          {isActive && <span class={styles.recentActiveDot} title="Active session" />}
                          <span class={styles.recentNickText}>{session.nickname || session.id.slice(0, 8)}</span>
                        </span>
                        <LedTeams teams={session.led_teams} />
                      </span>
                      <SessionModelLabel className={styles.recentModel} model={session.current_model} effort={session.reasoning_effort} />
                    </span>
                    <span class={styles.recentProject}>
                      {session.project?.display_name || session.project?.name || ''}
                    </span>
                    <SessionSummaryActionStatus action={summaryActions[session.id]} hasSummary={!!session.summary_updated_at} hasDescription={!!session.summary} error={statusError} />
                    <span class={clsx(styles.recentMsgs, styles.numCell)}>
                      {session.message_count ?? ''}
                      {session.messages_since_compaction != null && (
                        <small class={styles.sinceCompaction} title="Messages since the latest compaction">
                          +{session.messages_since_compaction} since compact
                        </small>
                      )}
                    </span>
                    <span
                      class={clsx(
                        styles.recentContext,
                        styles.numCell,
                        !contextTokens && styles.numCellEmpty,
                        contextLevel === 'warning' && styles.contextWarning,
                        contextLevel === 'critical' && styles.contextCritical,
                      )}
                      data-testid="session-row--context"
                      data-context-level={contextLevel}
                    >
                      {contextTokens ? `${Math.round(contextTokens / 1000)}k` : '\u2014'}
                    </span>
                    <span
                      class={clsx(styles.recentContext, styles.numCell, !baselineTokens && styles.numCellEmpty)}
                      data-testid="session-row--baseline"
                      title={baselineTokens ? 'Baseline: first turn after the last compaction' : 'Baseline not measured yet'}
                    >
                      {baselineTokens ? `${Math.round(baselineTokens / 1000)}k` : '\u2014'}
                    </span>
                    <span class={clsx(styles.recentTime, styles.numCell, isActive && styles.recentTimeActive)}>
                      <TranscriptUpdatedTime transcript={session} />
                      <button
                        class={styles.recentDeleteBtn}
                        title="Delete session"
                        aria-label="Delete session"
                        onClick={(e: MouseEvent) => {
                          e.preventDefault()
                          e.stopPropagation()
                          setDeleteTarget(session)
                        }}
                      >
                        <Trash2 size={12} />
                      </button>
                    </span>

                    {isPeeking && (
                      <div
                        class={clsx(styles.summaryPeek, peek?.up && styles.summaryPeekUp)}
                        data-testid="session-row--summary-peek"
                        onMouseEnter={clearPeekTimers}
                        onMouseLeave={handleMarkerLeave}
                        onClick={(e: MouseEvent) => e.stopPropagation()}
                      >
                        <div class={styles.summaryPeekHeader}>
                          <AlignLeft size={12} class={styles.summaryPeekGlyph} />
                          <span class={styles.summaryPeekLabel}>Summary</span>
                          <span class={styles.summaryPeekMeta}>
                            {snapshot
                              ? `${snapshot.assistant_handle} \u00b7 ${formatRelativeTime(snapshot.updated_at)}`
                              : isLoadingSummary
                                ? 'loading\u2026'
                                : ''}
                          </span>
                          <span class={styles.summaryPeekSpacer} />
                          <span class={styles.summaryPeekOpen}>Open &#8599;</span>
                        </div>
                        {/* The short description leads — it exists on far more
                            sessions than a snapshot does. The snapshot, when
                            there is one, follows in muted text. */}
                        {session.summary && (
                          <p class={styles.summaryPeekLead}>{session.summary}</p>
                        )}
                        {snapshot ? (
                          <div class={styles.summaryPeekBody}>{snapshot.content}</div>
                        ) : isLoadingSummary ? (
                          <div class={styles.summaryPeekMuted}>Fetching summary&#8230;</div>
                        ) : !session.summary ? (
                          <div class={styles.summaryPeekMuted}>No summary yet.</div>
                        ) : null}
                      </div>
                    )}
                  </a>
                )
              })}
            </div>
          </div>
          )
        })}

      </div>

      {deleteTarget && (
        <ConfirmModal
          title="Delete Session"
          message="Delete this session? This cannot be undone."
          confirmLabel="Delete"
          variant="danger"
          onConfirm={handleDeleteSession}
          onCancel={() => setDeleteTarget(null)}
        />
      )}

      {contextMenu && (
        <SessionContextMenu
          sessionId={contextMenu.sessionId}
          nickname={contextMenu.nickname}
          position={contextMenu.position}
          onClose={() => setContextMenu(null)}
          onShowToast={showToast}
          onDescribe={handleDescribe}
          onSummarize={id => { void handleSummarize(id, false) }}
          onSummarizeCompactLoad={id => { void handleSummarize(id, true) }}
          summaryDisabled={!!statusError || isSummaryActionRunning(summaryActions[contextMenu.sessionId])}
          summaryUnavailableReason={summaryUnavailable?.sessionId === contextMenu.sessionId ? summaryUnavailable.reason : undefined}
          compactDisabled={!visibleActiveSessionIds.includes(contextMenu.sessionId)}
          compactReason={!visibleActiveSessionIds.includes(contextMenu.sessionId) ? 'Resume this session in a terminal first.' : 'Summarize, then compact and load the saved summary. Requires an empty terminal prompt.'}
        />
      )}
    </div>
  )
}

export function ReposSection({ handle }: Props) {
  const [projects, setProjects] = useState<SessionProject[]>([])
  const [totalSessions, setTotalSessions] = useState(0)
  const [isLoading, setIsLoading] = useState(true)
  const [repoFilter, setRepoFilter] = useState('')
  const [syncStatus, setSyncStatus] = useState<SessionSyncStatus | null>(null)

  useEffect(() => {
    let mounted = true
    setIsLoading(true)

    Promise.all([
      getSessionProjects(handle),
      getSessionSyncStatus(handle),
    ])
      .then(([projectsData, syncData]) => {
        if (!mounted) return
        setProjects(projectsData.projects || [])
        setTotalSessions(projectsData.total_sessions || 0)
        setSyncStatus(syncData)
      })
      .catch(() => {})
      .finally(() => {
        if (mounted) setIsLoading(false)
      })

    return () => { mounted = false }
  }, [handle])

  if (isLoading) {
    return <div class={styles.loading}>Loading repos...</div>
  }

  return (
    <div class={styles.root}>
      <div class={styles.toolbar}>
        <input
          type="text"
          class={styles.filterInput}
          placeholder="Filter repos..."
          value={repoFilter}
          onInput={(e) => setRepoFilter((e.target as HTMLInputElement).value)}
        />
      </div>

      {/* Project list */}
      {(() => {
        const rq = repoFilter.toLowerCase().trim()
        const filtered = rq
          ? projects.filter((p) => {
              const name = (p.matched_project?.name || p.matched_project?.handle || p.decoded_path || '').toLowerCase()
              return name.includes(rq)
            })
          : projects
        return filtered.length === 0 ? (
          <div class={styles.empty}>{rq ? 'No matching repos.' : 'No session transcripts found.'}</div>
        ) : (
          <div class={styles.projectList}>
            {filtered.map((project) => {
              const href = project.matched_project
                ? `/projects/${project.matched_project.id}/sessions`
                : `/assistants/${handle}/sessions/${encodeURIComponent(project.dir_name)}`
              return (
                <Link
                  key={project.dir_name}
                  href={href}
                  class={clsx(cardStyles.card, cardStyles.interactive, styles.projectCard)}
                >
                  <div class={styles.projectInfo}>
                    <div class={styles.projectName}>
                      {project.matched_project?.name || project.decoded_path}
                    </div>
                    {project.matched_project && project.decoded_path !== project.matched_project.name && (
                      <div class={styles.projectPath}>{project.decoded_path}</div>
                    )}
                    <div class={styles.projectMeta}>
                      <span class={styles.badge}>{formatBytes(project.total_size)}</span>
                      <span class={styles.badge}>{formatRelativeTime(project.last_modified)}</span>
                    </div>
                  </div>
                  <div class={styles.projectCount}>
                    <span class={styles.countValue}>{project.session_count}</span>
                    <span class={styles.countLabel}>sessions</span>
                  </div>
                </Link>
              )
            })}
          </div>
        )
      })()}

      {/* Sync footer */}
      {syncStatus && (
        <div class={styles.syncFooter}>
          <div class={styles.syncInfo}>
            <span>{syncStatus.embedded_sessions} of {totalSessions} sessions embedded</span>
            <span class={styles.statSep}>&middot;</span>
            <span>{syncStatus.total_chunks} chunks indexed</span>
            {syncStatus.last_sync && (
              <>
                <span class={styles.statSep}>&middot;</span>
                <span>Last sync: {formatRelativeTime(syncStatus.last_sync)}</span>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
