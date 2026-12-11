import { useCallback, useEffect, useRef, useState } from 'preact/hooks'
import { ChevronDown, ChevronRight, ExternalLink } from 'lucide-preact'
import { PageHeader } from '../components/layout'
import styles from './LocalAppsPage.module.css'

type App = { id: string; name: string; description?: string; url?: string; readiness?: string; inherit_theme?: boolean; state: string; desired: boolean; missing?: boolean; error?: string; logError?: string; logs: string; hasLogs?: boolean }
type Result = { apps: App[]; error: string | null }

function themedUrl(value: string): string {
  const url = new URL(value)
  const theme = document.documentElement.getAttribute('data-theme')
  url.searchParams.set('khef_theme', theme === 'light' || theme === 'dark' ? theme : window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
  return url.toString()
}

async function call(path: string, signal = AbortSignal.timeout(20000)): Promise<Result> {
  const response = await fetch(`/api/local-apps${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Khef-Local-Apps': '1' }, body: '{}', signal })
  const body = await response.json()
  if (!response.ok) throw new Error(body.error || 'Request failed')
  return body
}

export function LocalAppsPage() {
  const [result, setResult] = useState<Result | null>(null)
  const [error, setError] = useState('')
  const [refreshError, setRefreshError] = useState('')
  const [pending, setPending] = useState<string | null>(null)
  const [expandedLogs, setExpandedLogs] = useState<Record<string, boolean>>({})
  const generation = useRef(0)
  const mutating = useRef(false)
  const polling = useRef(false)
  const pollController = useRef<AbortController | null>(null)
  const refresh = useCallback(async () => {
    if (mutating.current || polling.current) return
    polling.current = true
    const controller = new AbortController()
    pollController.current = controller
    const current = ++generation.current
    try { const value = await call('/list', AbortSignal.any([controller.signal, AbortSignal.timeout(20000)])); if (current === generation.current) { setResult(value); setRefreshError('') } } catch (e) { if (current === generation.current) setRefreshError((e as Error).message) }
    finally { polling.current = false; pollController.current = null }
  }, [])
  useEffect(() => { void refresh(); const timer = setInterval(refresh, 3000); return () => { ++generation.current; pollController.current?.abort(); clearInterval(timer) } }, [refresh])
  async function change(app: App, action: 'start' | 'stop' | 'restart') {
    setPending(app.id)
    mutating.current = true
    ++generation.current
    pollController.current?.abort()
    try { setResult(await call(`/${encodeURIComponent(app.id)}/${action}`)); setError('') }
    catch (e) { setError((e as Error).message) }
    finally { mutating.current = false; setPending(null); await refresh() }
  }
  async function openLogs(app: App) {
    const tab = window.open('', '_blank')
    if (!tab) { setError('Allow pop-ups to open the full log.'); return }
    try {
      const response = await fetch(`/api/local-apps/${encodeURIComponent(app.id)}/log-link`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Khef-Local-Apps': '1' }, body: '{}' })
      if (!response.ok) throw new Error('Unable to open app logs')
      const body = await response.json()
      tab.location.href = body.url
    } catch (e) { tab.close(); setError((e as Error).message) }
  }
  return <div class={styles.page}>
    <PageHeader title="Apps" />
    <div class={styles.body}>
    {(error || refreshError || result?.error) && <div role="alert" class={styles.error}>{error || refreshError || result?.error}</div>}
    {!result && !error && !refreshError && <p class={styles.muted}>Loading apps…</p>}
    {result?.apps.length === 0 && <p class={styles.muted}>No apps registered yet. See the local apps guide to add one.</p>}
    <div class={styles.list}>{result?.apps.map(app => {
      const running = app.state === 'running'
      const canStart = ['stopped', 'failed'].includes(app.state)
      const busy = pending !== null || ['starting', 'stopping'].includes(app.state)
      const logLines = (app.logs || '').split('\n')
      if (logLines.at(-1) === '') logLines.pop()
      return <article class={styles.card} key={app.id}>
        <div class={styles.row}><div class={styles.icon} aria-hidden="true">{app.name[0]?.toUpperCase()}</div>
          <div class={styles.info}><div class={styles.title}><h3>{app.name}</h3><span class={`${styles.status} ${running ? styles.running : app.state === 'failed' || app.state === 'unknown' ? styles.failed : ''}`}>{app.state}</span></div>
            {app.description && <p>{app.description}</p>}{app.error && <p class={styles.errorText}>{app.error}</p>}</div>
          <div class={styles.actions}>{app.url && <a class={`${styles.button} ${!running ? styles.disabled : ''}`} href={running ? app.inherit_theme ? themedUrl(app.url) : app.url : undefined} target="_blank" rel="noopener noreferrer" aria-label={`Open ${app.name}`} aria-disabled={!running}><ExternalLink size={15} /></a>}
            {canStart && !app.missing && <button class={`${styles.button} ${styles.primary}`} aria-label={`${app.state === 'failed' ? 'Retry' : 'Start'} ${app.name}`} disabled={busy || !!result.error} onClick={() => void change(app, 'start')}>{pending === app.id ? 'Working…' : app.state === 'failed' ? 'Retry' : 'Start'}</button>}
            {running && <button class={styles.button} aria-label={`Restart ${app.name}`} disabled={busy || !!result.error} onClick={() => void change(app, 'restart')}>Restart</button>}
            {(!canStart || app.desired) && <button class={`${styles.button} ${styles.stop}`} aria-label={`Stop ${app.name}`} disabled={busy || (!!result.error && !app.desired)} onClick={() => void change(app, 'stop')}>Stop</button>}</div></div>
        {app.url && <div class={styles.address}>Address <code>{app.url}</code></div>}
        {app.readiness === 'unavailable' && <div class={styles.address}>Process running; health check unavailable</div>}
        {app.logError && <div class={styles.address} role="alert">{app.logError}</div>}
        {(app.hasLogs ?? Boolean(app.logs)) && <div class={styles.logs}><div class={styles.logHeader}>
          <button class={styles.logToggle} aria-expanded={!!expandedLogs[app.id]} onClick={() => setExpandedLogs(current => ({ ...current, [app.id]: !current[app.id] }))}>Logs {expandedLogs[app.id] ? <ChevronDown size={14} /> : <ChevronRight size={14} />}</button>
        </div>{expandedLogs[app.id] && <>
          {app.hasLogs !== undefined && <div class={styles.logHeader}><button class={styles.openLog} onClick={() => void openLogs(app)} aria-label={`Open full log for ${app.name}`}>Full log <ExternalLink size={12} /></button></div>}
          <pre>{logLines.slice(-100).join('\n')}</pre>
        </>}</div>}
      </article>
    })}</div>
    </div>
  </div>
}
