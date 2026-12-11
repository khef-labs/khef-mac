import { useState, useEffect, useMemo } from 'preact/hooks'
import { useLocation, useSearch } from 'wouter-preact'
import clsx from 'clsx'
import { GripVertical, Inbox } from 'lucide-preact'
import { getSessionCounts, getSettings, updateSettings, type SessionCount } from '../lib/api'
import { PageHeader } from '../components/layout'
import { useToast } from '../components/ui'
import { SessionsSection } from './assistant/SessionsSection'
import { ManageSessionsView } from './assistant/ManageSessionsView'
import { useDocumentTitle } from '../hooks'
import styles from './SessionsPage.module.css'

export function SessionsPage() {
  useDocumentTitle('Sessions')
  const [, setLocation] = useLocation()
  const searchString = useSearch()
  const { showToast } = useToast()
  const params = useMemo(() => new URLSearchParams(searchString), [searchString])
  const assistantFromUrl = params.get('assistant') || ''
  const projectFromUrl = params.get('project') || ''
  // 'unnamed' is the legacy value — still accepted so old bookmarks keep working
  const viewParam = params.get('view')
  const viewFromUrl = viewParam === 'manage' || viewParam === 'unnamed' ? 'manage' : 'browse'

  const [counts, setCounts] = useState<SessionCount[]>([])
  const [countsLoading, setCountsLoading] = useState(true)
  const [activeHandle, setActiveHandle] = useState<string>('')
  const [view, setView] = useState<'browse' | 'manage'>(viewFromUrl)
  const [dragged, setDragged] = useState<string | null>(null)
  const [dragOver, setDragOver] = useState<string | null>(null)
  const [savingOrder, setSavingOrder] = useState(false)
  const [savedOrder, setSavedOrder] = useState<string[]>([])
  const [orderAvailable, setOrderAvailable] = useState(false)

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
    Promise.all([getSessionCounts(), getSettings().catch(() => null)])
      .then(([{ counts }, settings]) => {
        if (!mounted) return
        let order: string[] = []
        try {
          const stored = JSON.parse(settings?.settings['sessions.assistantTabOrder'] || '[]')
          if (Array.isArray(stored)) order = stored.filter((item): item is string => typeof item === 'string')
        } catch { /* Ignore invalid saved preferences. */ }
        setSavedOrder(order)
        setOrderAvailable(!!settings && 'sessions.assistantTabOrder' in settings.settings)
        const visible = [...counts].sort((a, b) => {
          const ai = order.indexOf(a.assistant_handle)
          const bi = order.indexOf(b.assistant_handle)
          return (ai < 0 ? order.length : ai) - (bi < 0 ? order.length : bi)
        })
        setCounts(visible)
        // An explicitly ordered first tab is the default, even if it has no sessions.
        const resolved = visible.find(c => c.assistant_handle === assistantFromUrl)?.assistant_handle
          ?? visible.find(c => order.includes(c.assistant_handle))?.assistant_handle
          ?? visible.find(c => c.total > 0 || c.active > 0)?.assistant_handle
          ?? visible[0]?.assistant_handle
          ?? ''
        setActiveHandle(resolved)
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
    const next = new URLSearchParams(searchString)
    next.set('assistant', handle)
    setLocation(`/sessions?${next.toString()}`)
  }

  const moveTab = async (source: string, target: string) => {
    setDragOver(null)
    setDragged(null)
    if (source === target || savingOrder || !orderAvailable) return
    const previous = counts
    const reordered = [...counts]
    const from = reordered.findIndex(c => c.assistant_handle === source)
    const to = reordered.findIndex(c => c.assistant_handle === target)
    if (from < 0 || to < 0) return
    reordered.splice(to, 0, reordered.splice(from, 1)[0])
    setCounts(reordered)
    setSavingOrder(true)
    try {
      const handles = reordered.map(c => c.assistant_handle)
      const nextOrder = [...handles, ...savedOrder.filter(handle => !handles.includes(handle))]
      await updateSettings({ 'sessions.assistantTabOrder': JSON.stringify(nextOrder) })
      setSavedOrder(nextOrder)
    } catch {
      setCounts(previous)
      showToast('Failed to save assistant tab order')
    } finally {
      setSavingOrder(false)
    }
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
              <div
                class={styles.assistantTabs}
                role="tablist"
                onDragOver={(e) => {
                  if (e.target !== e.currentTarget || !dragged) return
                  e.preventDefault()
                  setDragOver(counts[counts.length - 1]?.assistant_handle ?? null)
                }}
                onDrop={(e) => {
                  if (e.target !== e.currentTarget || !dragged || !counts.length) return
                  e.preventDefault()
                  void moveTab(dragged, counts[counts.length - 1].assistant_handle)
                }}
              >
                {counts.map(c => (
                  <button
                    key={c.assistant_handle}
                    role="tab"
                    aria-selected={activeHandle === c.assistant_handle}
                    class={clsx(styles.tab, activeHandle === c.assistant_handle && styles.tabActive, dragged === c.assistant_handle && styles.tabDragging, dragOver === c.assistant_handle && dragged && (counts.findIndex(item => item.assistant_handle === dragged) < counts.findIndex(item => item.assistant_handle === c.assistant_handle) ? styles.tabDragOverRight : styles.tabDragOverLeft))}
                    onClick={() => handleTabClick(c.assistant_handle)}
                    draggable={orderAvailable && !savingOrder}
                    onDragStart={(e) => { e.dataTransfer?.setData('text/plain', c.assistant_handle); setDragged(c.assistant_handle) }}
                    onDragOver={(e) => { e.preventDefault(); setDragOver(c.assistant_handle) }}
                    onDrop={(e) => { e.preventDefault(); if (dragged) void moveTab(dragged, c.assistant_handle) }}
                    onDragEnd={() => { setDragged(null); setDragOver(null) }}
                    onKeyDown={(e) => {
                      if (!e.shiftKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return
                      const index = counts.findIndex(item => item.assistant_handle === c.assistant_handle)
                      const target = counts[index + (e.key === 'ArrowLeft' ? -1 : 1)]
                      if (target) { e.preventDefault(); void moveTab(c.assistant_handle, target.assistant_handle) }
                    }}
                    title={orderAvailable ? 'Drag or use Shift + arrow keys to reorder. The first tab is the default.' : 'Tab ordering is unavailable.'}
                    data-testid={`sessions-page--tab-${c.assistant_handle}`}
                  >
                    <GripVertical size={13} class={styles.dragGrip} aria-hidden="true" />{c.assistant_name}
                  </button>
                ))}
              </div>
            </div>
          )}

          {view === 'manage' && activeHandle ? (
            <ManageSessionsView handle={activeHandle} />
          ) : (
              <div class={styles.tabPanels}>
                {activeHandle && (
                  <div class={styles.tabPanel}>
                    <SessionsSection key={activeHandle} handle={activeHandle} initialProjectFilter={projectFromUrl} />
                  </div>
                )}
              </div>
          )}
        </>
      )}
    </div>
  )
}
