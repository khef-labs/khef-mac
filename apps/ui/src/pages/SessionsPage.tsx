import { useState, useEffect, useMemo } from 'preact/hooks'
import { useLocation, useSearch } from 'wouter-preact'
import clsx from 'clsx'
import { Inbox } from 'lucide-preact'
import { getSessionCounts, type SessionCount } from '../lib/api'
import { PageHeader } from '../components/layout'
import { SessionsSection } from './assistant/SessionsSection'
import { ManageSessionsView } from './assistant/ManageSessionsView'
import { useDocumentTitle } from '../hooks'
import styles from './SessionsPage.module.css'

export function SessionsPage() {
  useDocumentTitle('Sessions')
  const [, setLocation] = useLocation()
  const searchString = useSearch()
  const params = useMemo(() => new URLSearchParams(searchString), [searchString])
  const assistantFromUrl = params.get('assistant') || ''
  const projectFromUrl = params.get('project') || ''
  // 'unnamed' is the legacy value — still accepted so old bookmarks keep working
  const viewParam = params.get('view')
  const viewFromUrl = viewParam === 'manage' || viewParam === 'unnamed' ? 'manage' : 'browse'

  const [counts, setCounts] = useState<SessionCount[]>([])
  const [countsLoading, setCountsLoading] = useState(true)
  const [activeHandle, setActiveHandle] = useState<string>('')
  const [mountedTabs, setMountedTabs] = useState<Set<string>>(new Set())
  const [view, setView] = useState<'browse' | 'manage'>(viewFromUrl)

  const handleViewChange = (next: 'browse' | 'manage') => {
    setView(next)
    const nextParams = new URLSearchParams(searchString)
    if (next === 'manage') nextParams.set('view', 'manage')
    else nextParams.delete('view')
    setLocation(`/sessions?${nextParams.toString()}`)
  }

  // Load counts once
  useEffect(() => {
    let mounted = true
    getSessionCounts()
      .then(({ counts }) => {
        if (!mounted) return
        const visible = counts
        setCounts(visible)
        // Pick the tab: URL > first with sessions > first overall
        const resolved = visible.find(c => c.assistant_handle === assistantFromUrl)?.assistant_handle
          ?? visible.find(c => c.total > 0 || c.active > 0)?.assistant_handle
          ?? visible[0]?.assistant_handle
          ?? ''
        setActiveHandle(resolved)
        if (resolved) setMountedTabs(new Set([resolved]))
      })
      .catch(() => {})
      .finally(() => { if (mounted) setCountsLoading(false) })
    return () => { mounted = false }
  }, [])

  const subline = useMemo(() => {
    const parts = counts
      .filter(c => c.total > 0)
      .map(c => `${c.total.toLocaleString()} ${c.assistant_name}`)
    const running = counts.reduce((sum, c) => sum + (c.active || 0), 0)
    if (running > 0) parts.push(`${running} running now`)
    return parts.join(' \u00b7 ')
  }, [counts])

  const handleTabClick = (handle: string) => {
    setActiveHandle(handle)
    setMountedTabs(prev => prev.has(handle) ? prev : new Set([...prev, handle]))
    const next = new URLSearchParams(searchString)
    next.set('assistant', handle)
    setLocation(`/sessions?${next.toString()}`)
  }

  return (
    <div class={styles.page}>
      <div class={styles.header}>
        <div>
          <PageHeader title="Sessions" />
          {/* Live counts replace the static subtitle and carry what the tab
              badges used to say. */}
          <p class={styles.subtitle} data-testid="sessions-page--subline">
            {countsLoading ? 'Loading sessions...' : subline}
          </p>
        </div>
        <div class={styles.headerActions}>
          <a
            class={styles.liveMessagesLink}
            href="/sessions/live-messages"
            onClick={(e) => { e.preventDefault(); setLocation('/sessions/live-messages') }}
            data-testid="sessions-page--live-messages-link"
          >
            <Inbox size={13} /> Live Messages
          </a>
          <div class={styles.viewToggle}>
            <button
              class={clsx(styles.viewBtn, view === 'browse' && styles.viewBtnActive)}
              onClick={() => handleViewChange('browse')}
              data-testid="sessions-page--view-browse"
            >
              Browse
            </button>
            <button
              class={clsx(styles.viewBtn, view === 'manage' && styles.viewBtnActive)}
              onClick={() => handleViewChange('manage')}
              data-testid="sessions-page--view-manage"
            >
              Manage
            </button>
          </div>
        </div>
      </div>

      {countsLoading ? (
        <div class={styles.loading}>Loading sessions...</div>
      ) : counts.length === 0 ? (
        <div class={styles.empty}>No sessions synced yet.</div>
      ) : (
        <>
          {counts.length > 1 && (
            <div class={styles.tabsRow}>
              <div class={styles.assistantTabs} role="tablist">
                {counts.map(c => (
                  <button
                    key={c.assistant_handle}
                    role="tab"
                    aria-selected={activeHandle === c.assistant_handle}
                    class={clsx(styles.tab, activeHandle === c.assistant_handle && styles.tabActive)}
                    onClick={() => handleTabClick(c.assistant_handle)}
                    data-testid={`sessions-page--tab-${c.assistant_handle}`}
                  >
                    {c.assistant_name}
                  </button>
                ))}
              </div>
            </div>
          )}

          {view === 'manage' && activeHandle ? (
            <ManageSessionsView handle={activeHandle} />
          ) : (
            <div class={styles.tabPanels}>
              {[...mountedTabs].map(handle => (
                <div
                  key={handle}
                  class={clsx(styles.tabPanel, activeHandle !== handle && styles.tabPanelHidden)}
                >
                  <SessionsSection handle={handle} initialProjectFilter={projectFromUrl} />
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  )
}
