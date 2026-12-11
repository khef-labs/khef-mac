import { Link, useLocation } from 'wouter-preact'
import { useEffect, useMemo, useState } from 'preact/hooks'
import { Search, FolderKanban, Bot, ChartBarBig, Settings, Sparkles, MessageSquare, Database, Zap, FileCode, HardDrive, ScrollText, Users, Send, Image as ImageIcon, Bell, PanelLeftClose, PanelLeftOpen, PanelsTopLeft, AppWindow } from 'lucide-preact'
import clsx from 'clsx'
import type { ComponentChildren } from 'preact'
import { useFetch } from '../../hooks'
import { getMcpServersHealth } from '../../lib/api'
import { getDismissedServers } from '../../lib/mcpDismissed'
import { getSettings, isPageMetaFooterVisible, subscribeSettings } from '../../lib/settings'
import { loadStore, saveSession, saveStore } from '../../lib/store'
import { PageMetaFooter } from './PageMetaFooter'
import { NotificationsProvider, useNotifications } from '../shared/NotificationsContext'
import { NotificationsToasts } from '../shared/NotificationsToasts'
import { QuestionHost } from '../agent-questions'
import styles from './AppShell.module.css'

interface Props {
  children: ComponentChildren
}

export function AppShell({ children }: Props) {
  return (
    <NotificationsProvider>
      <AppShellInner>{children}</AppShellInner>
    </NotificationsProvider>
  )
}

function AppShellInner({ children }: Props) {
  const [location] = useLocation()
  const { total: notificationCount, topSeverity } = useNotifications()
  const [settings, setSettings] = useState(getSettings)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => loadStore().shell.sidebarCollapsed)
  const [mobileOpen, setMobileOpen] = useState(false)
  const [isMobile, setIsMobile] = useState(() => typeof window !== 'undefined' && window.matchMedia('(max-width: 768px)').matches)

  function toggleSidebar() {
    if (isMobile) {
      setMobileOpen(false)
      return
    }
    const next = !sidebarCollapsed
    setSidebarCollapsed(next)
    saveStore({ shell: { sidebarCollapsed: next } })
  }

  // Fetch MCP server health for nav badge
  const { data: mcpHealth } = useFetch(
    'mcp-servers-health',
    getMcpServersHealth,
    { staleTime: 60000 } // Check every minute
  )

  // Filter out dismissed servers from issue count
  const activeIssues = useMemo(() => {
    if (!mcpHealth) return 0
    const dismissed = getDismissedServers()
    let count = 0
    for (const assistant of mcpHealth.assistants) {
      for (const server of assistant.servers) {
        if ((server.status === 'stale' || server.status === 'unavailable') && !dismissed.has(server.name)) {
          count++
        }
      }
    }
    return count
  }, [mcpHealth])

  useEffect(() => {
    if (location.startsWith('/memories/')) return
    if (typeof window === 'undefined') return
    saveSession({ lastLocation: location })
  }, [location])

  useEffect(() => subscribeSettings(setSettings), [])

  useEffect(() => {
    const query = window.matchMedia('(max-width: 768px)')
    const update = () => setIsMobile(query.matches)
    query.addEventListener('change', update)
    return () => query.removeEventListener('change', update)
  }, [])

  useEffect(() => setMobileOpen(false), [location])

  return (
    <div class={clsx(styles.shell, sidebarCollapsed && styles.shellCollapsed)} data-testid="app-shell">
      {mobileOpen && <button class={styles.mobileBackdrop} type="button" aria-label="Close navigation" onClick={() => setMobileOpen(false)} />}
      <aside id="main-sidebar" class={clsx(styles.sidebar, sidebarCollapsed && styles.sidebarCollapsed, mobileOpen && styles.sidebarOpen)} aria-label="Main navigation" data-testid="app-sidebar">
        <div class={styles.sidebarHeader}>
          <Link href="/" class={styles.logo} aria-label="Khef home" title={sidebarCollapsed ? 'Khef home' : undefined}>
            <img src="/favicon.png?v=2" alt="" class={styles.logoIcon} />
            <span class={styles.logoText}>Khef</span>
          </Link>
          <button
            class={styles.sidebarToggle}
            type="button"
            aria-label={isMobile ? 'Close navigation' : sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            aria-controls="main-sidebar"
            aria-expanded={isMobile ? mobileOpen : !sidebarCollapsed}
            title={isMobile ? 'Close navigation' : sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            onClick={toggleSidebar}
            data-testid="sidebar-toggle"
          >
            {sidebarCollapsed ? <PanelLeftOpen size={19} /> : <PanelLeftClose size={19} />}
          </button>
        </div>
        <nav class={styles.nav}>
          <Link
            href="/search"
            class={clsx(
              styles.navLink,
              location.startsWith('/search') && styles.navLinkActive
            )}
            data-testid="nav--search"
            title="Search"
            aria-label="Search"
          >
            <Search size={18} />
            <span class={styles.navLabel}>Search</span>
          </Link>
          <Link
            href="/projects"
            class={clsx(
              styles.navLink,
              location.startsWith('/projects') && styles.navLinkActive
            )}
            data-testid="nav--projects"
            title="Projects"
            aria-label="Projects"
          >
            <FolderKanban size={18} />
            <span class={styles.navLabel}>Projects</span>
          </Link>
          <Link
            href="/assistants"
            class={clsx(
              styles.navLink,
              location.startsWith('/assistants') && styles.navLinkActive
            )}
            data-testid="nav--assistants"
            title="Assistants"
            aria-label="Assistants"
          >
            <Bot size={18} />
            <span class={styles.navLabel}>Assistants</span>
            {activeIssues > 0 && (
              <span class={styles.badge}>{activeIssues}</span>
            )}
          </Link>
          <Link
            href="/sessions"
            class={clsx(
              styles.navLink,
              location.startsWith('/sessions') && styles.navLinkActive
            )}
            data-testid="nav--sessions"
            title="Sessions"
            aria-label="Sessions"
          >
            <ScrollText size={18} />
            <span class={styles.navLabel}>Sessions</span>
          </Link>
          <Link
            href="/teams"
            class={clsx(
              styles.navLink,
              location.startsWith('/teams') && styles.navLinkActive
            )}
            data-testid="nav--teams"
            title="Teams"
            aria-label="Teams"
          >
            <Users size={18} />
            <span class={styles.navLabel}>Teams</span>
          </Link>
          <Link
            href="/prompts"
            class={clsx(
              styles.navLink,
              location.startsWith('/prompts') && styles.navLinkActive
            )}
            data-testid="nav--prompts"
            title="Prompts"
            aria-label="Prompts"
          >
            <Sparkles size={18} />
            <span class={styles.navLabel}>Prompts</span>
          </Link>
          <Link
            href="/chat"
            class={clsx(
              styles.navLink,
              location.startsWith('/chat') && styles.navLinkActive
            )}
            data-testid="nav--chat"
            title="Chat"
            aria-label="Chat"
          >
            <MessageSquare size={18} />
            <span class={styles.navLabel}>Chat</span>
          </Link>
          <Link
            href="/kvec"
            class={clsx(
              styles.navLink,
              location.startsWith('/kvec') && styles.navLinkActive
            )}
            data-testid="nav--kvec"
            title="Kvec"
            aria-label="Kvec"
          >
            <Database size={18} />
            <span class={styles.navLabel}>Kvec</span>
          </Link>
          <Link
            href="/kdag"
            class={clsx(
              styles.navLink,
              location.startsWith('/kdag') && styles.navLinkActive
            )}
            data-testid="nav--kdag"
            title="Kdag"
            aria-label="Kdag"
          >
            <Zap size={18} />
            <span class={styles.navLabel}>Kdag</span>
          </Link>
          <Link
            href="/kapi"
            class={clsx(
              styles.navLink,
              (location === '/kapi' || location.endsWith('/kapi')) && styles.navLinkActive
            )}
            data-testid="nav--kapi"
            title="Kapi"
            aria-label="Kapi"
          >
            <Send size={18} />
            <span class={styles.navLabel}>Kapi</span>
          </Link>
          <Link href="/tabs" class={clsx(styles.navLink, location === '/tabs' && styles.navLinkActive)} data-testid="nav--tabs" title="Tabs" aria-label="Tabs">
            <PanelsTopLeft size={18} /><span class={styles.navLabel}>Tabs</span>
          </Link>
          <Link href="/apps" class={clsx(styles.navLink, location.startsWith('/apps') && styles.navLinkActive)} data-testid="nav--apps" title="Apps" aria-label="Apps">
            <AppWindow size={18} /><span class={styles.navLabel}>Apps</span>
          </Link>
          <Link
            href="/editor"
            class={clsx(
              styles.navLink,
              location.startsWith('/editor') && styles.navLinkActive
            )}
            data-testid="nav--editor"
            title="Editor"
            aria-label="Editor"
          >
            <FileCode size={18} />
            <span class={styles.navLabel}>Editor</span>
          </Link>
          <Link
            href="/kpic"
            class={clsx(
              styles.navLink,
              location.startsWith('/kpic') && styles.navLinkActive
            )}
            data-testid="nav--kpic"
            title="Kpic"
            aria-label="Kpic"
          >
            <ImageIcon size={18} />
            <span class={styles.navLabel}>Kpic</span>
          </Link>
          <Link
            href="/dbx"
            class={clsx(
              styles.navLink,
              location.startsWith('/dbx') && styles.navLinkActive
            )}
            data-testid="nav--database"
            title="Dbx"
            aria-label="Dbx"
          >
            <HardDrive size={18} />
            <span class={styles.navLabel}>Dbx</span>
          </Link>
          <Link
            href="/stats"
            class={clsx(
              styles.navLink,
              location.startsWith('/stats') && styles.navLinkActive
            )}
            data-testid="nav--stats"
            title="Stats"
            aria-label="Stats"
          >
            <ChartBarBig size={18} />
            <span class={styles.navLabel}>Stats</span>
          </Link>
          <Link
            href="/alerts"
            class={clsx(
              styles.navLink,
              location.startsWith('/alerts') && styles.navLinkActive
            )}
            data-testid="nav--alerts"
            title="Alerts"
            aria-label="Alerts"
          >
            <Bell
              size={18}
              class={clsx(
                notificationCount > 0 && styles.bellActive,
                notificationCount > 0 && topSeverity === 'error' && styles.bellError,
                notificationCount > 0 && topSeverity === 'info' && styles.bellInfo
              )}
            />
            <span class={styles.navLabel}>Alerts</span>
          </Link>
          <Link
            href="/settings"
            class={clsx(
              styles.navLink,
              location.startsWith('/settings') && styles.navLinkActive
            )}
            data-testid="nav--settings"
            title="Settings"
            aria-label="Settings"
          >
            <Settings size={18} />
            <span class={styles.navLabel}>Settings</span>
          </Link>
        </nav>
        <footer class={styles.footer}>Khef</footer>
      </aside>
      <main class={styles.main}>
        {!mobileOpen && (
          <button class={styles.mobileToggle} type="button" aria-label="Open navigation" aria-controls="main-sidebar" aria-expanded={false} onClick={() => setMobileOpen(true)}>
            <PanelLeftOpen size={19} />
          </button>
        )}
        <div class={styles.content}>{children}</div>
        {isPageMetaFooterVisible(settings) && <PageMetaFooter />}
      </main>
      <NotificationsToasts />
      <QuestionHost />
    </div>
  )
}
