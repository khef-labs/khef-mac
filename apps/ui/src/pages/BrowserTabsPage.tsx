import { useEffect, useMemo, useRef, useState } from 'preact/hooks'
import { Link, useLocation, useSearch } from 'wouter-preact'
import { Archive, CopyMinus, PanelsTopLeft } from 'lucide-preact'
import {
  BrowserTabPages,
  type CapturedPage,
} from './browser-tabs/BrowserTabPages'
import { BrowserTabCollections } from './browser-tabs/BrowserTabCollections'
import { BrowserTabParking, type Parking } from './BrowserTabParking'
import {
  TabDedupPreview,
  type DedupPreview,
} from './browser-tabs/TabDedupPreview'
import { SessionDestination } from './browser-tabs/SessionDestination'
import { request, TabsRequestError } from './browser-tabs/request'
import type { Latest, Tab, Topic } from './browser-tabs/types'
import { stamp } from './browser-tabs/types'
import styles from './browser-tabs/TabsWorkspace.module.css'
import parkingStyles from './BrowserTabsPage.module.css'

const areaLinks = [
  { name: 'Pages', href: '/tabs', view: 'pages' },
  { name: 'Sessions', href: '/tabs?view=sessions', view: 'sessions' },
  { name: 'Collections', href: '/tabs?view=collections', view: 'collections' },
]

export function BrowserTabsPage() {
  const [, navigate] = useLocation()
  const query = new URLSearchParams(useSearch())
  const area = query.get('view')
  const view =
    area === 'sessions' || area === 'parked'
      ? 'sessions'
      : area === 'collections'
        ? 'collections'
        : 'pages'
  const [machine, setMachine] = useState('')
  const [current, setCurrent] = useState('')
  const [machines, setMachines] = useState<string[]>([])
  const [library, setLibrary] = useState<CapturedPage[]>([])
  const [latest, setLatest] = useState<Latest | null>(null)
  const [topics, setTopics] = useState<Topic[]>([])
  const [schedule, setSchedule] = useState<{
    enabled: boolean
    cron_expression?: string
  } | null>(null)
  const [parking, setParking] = useState<Parking | null>(null)
  const [dedup, setDedup] = useState<DedupPreview | null>(null)
  const [destination, setDestination] = useState<{
    ids: string[]
    name?: string
  } | null>(null)
  const [busy, setBusy] = useState(0)
  const [loadError, setLoadError] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [revision, refresh] = useState(0)
  const loadedMachines = useRef(new Set<string>())
  const local = !!machine && machine === current
  useEffect(() => {
    let live = true
    let loaded = false
    let failures = 0
    const bootstrap = () =>
      request('/machines')
        .then((data) => {
          if (live && !loaded) {
            loaded = true
            setLoadError('')
            setCurrent(data.current)
            setMachine(data.current)
            setMachines([
              ...new Set([
                data.current,
                ...data.machines.map((m: any) => m.machine),
              ]),
            ] as string[])
          }
        })
        .catch((e) => {
          failures++
          if (
            live &&
            !(failures === 1 && e instanceof TabsRequestError && e.transient)
          )
            setLoadError(e.message)
        })
    bootstrap()
    const retry = setInterval(() => {
      if (!loaded) bootstrap()
    }, 3000)
    return () => {
      live = false
      clearInterval(retry)
    }
  }, [])
  useEffect(() => {
    if (!machine) return
    let live = true
    const controller = new AbortController()
    let librarySince = ''
    let pending = false
    let failures = 0
    async function load() {
      if (pending) return
      pending = true
      try {
        const [snapshot, status, catalog, scheduleInfo] = await Promise.all([
          request(
            '/latest?' +
              new URLSearchParams({ machine, library_since: librarySince }),
            undefined,
            controller.signal,
          ),
          request(
            '/parking?' + new URLSearchParams({ machine, working_only: '1' }),
            undefined,
            controller.signal,
          ),
          request('/topics', undefined, controller.signal),
          request('/schedule', undefined, controller.signal).catch(
            () => undefined,
          ),
        ])
        if (live) {
          loadedMachines.current.add(machine)
          failures = 0
          if (Array.isArray(snapshot.library)) {
            setLibrary(snapshot.library)
            librarySince = snapshot.library_version || snapshot.id || ''
          }
          setLatest(snapshot)
          setParking(status)
          setTopics(catalog.topics || [])
          if (scheduleInfo !== undefined)
            setSchedule(scheduleInfo.schedule || null)
          setLoadError('')
        }
      } catch (e) {
        failures++
        const firstTransient =
          !loadedMachines.current.has(machine) &&
          failures === 1 &&
          e instanceof TabsRequestError &&
          e.transient
        if (live && !firstTransient) setLoadError((e as Error).message)
      } finally {
        pending = false
      }
    }
    load()
    const timer = setInterval(load, 3000)
    return () => {
      live = false
      controller.abort()
      clearInterval(timer)
    }
  }, [machine, revision])
  const pages = useMemo(() => {
    const byId = new Map<string, CapturedPage>()
    for (const page of library)
      byId.set(String(page.page_id), { ...page, is_open: false })
    for (const tab of latest?.tabs || []) {
      const id = String(tab.page_id)
      const previous = byId.get(id)
      if (previous?.is_open && !tab.selected) continue
      byId.set(id, { ...previous, ...tab, is_open: true })
    }
    return [...byId.values()].map((page) => ({
      ...page,
      page_id: String(page.page_id),
      topics: page.topics?.map((topic) => ({ ...topic, id: String(topic.id) })),
    }))
  }, [library, latest])

  async function save(path: string, body?: unknown, method?: string) {
    setBusy((n) => n + 1)
    setError('')
    try {
      const result = await request(path, body, undefined, method)
      refresh((n) => n + 1)
      return result
    } finally {
      setBusy((n) => n - 1)
    }
  }
  function report(reason: unknown) {
    setError((reason as Error).message)
  }
  async function parkingAction(action: string, id?: string, options = {}) {
    const result = await save('/parking/' + action, { id, ...options })
    if (result?.batch !== undefined) setParking(result)
    return result
  }
  async function prepare() {
    setNotice('')
    try {
      await parkingAction('prepare')
    } catch (e) {
      report(e)
    }
  }
  async function capture() {
    try {
      const result = await save('/capture', {})
      setNotice(
        result.outcome === 'ok'
          ? 'Capture updated.'
          : result.message || 'Capture recorded.',
      )
    } catch (e) {
      report(e)
    }
  }
  async function prepareDedup() {
    setDedup(await save('/dedup/preview', {}))
  }
  async function focusTab(tab: Tab) {
    if (local && tab.state_id)
      await save('/focus', { state_id: tab.state_id }).catch(report)
  }
  function collections(id?: string) {
    navigate(
      '/tabs?' +
        new URLSearchParams({
          view: 'collections',
          ...(id && { collection: id }),
        }),
    )
  }
  const currentOperation = parking?.batch && parking.batch.phase !== 'parked' && !parking.batch.finished_at
  const canPark = local && !busy && !currentOperation
  const progress = schedule?.enabled
    ? schedule.cron_expression === '0 * * * *'
      ? 'Capturing hourly'
      : 'Scheduled capture on'
    : schedule
      ? 'Capture schedule paused'
      : ''
  return (
    <main class={styles.workspace}>
      <header class={styles.bar}>
        <span class={styles.brand}>
          <PanelsTopLeft size={21} aria-hidden="true" />
          Tabs
        </span>
        <nav class={styles.nav} aria-label="Tabs views">
          {areaLinks.map((link) => (
            <Link
              key={link.view}
              href={link.href}
              aria-current={view === link.view ? 'page' : undefined}
            >
              {link.name}
            </Link>
          ))}
        </nav>
        <div class={styles.actions}>
          {machines.length > 1 && (
            <label class={styles.machine}>
              Machine
              <select
                aria-label="Machine"
                value={machine}
                disabled={!!busy}
                onChange={(e) => {
                  setMachine(e.currentTarget.value)
                  setLibrary([])
                  setLatest(null)
                  setParking(null)
                  setNotice('')
                  setError('')
                  setDestination(null)
                  setDedup(null)
                }}
              >
                {machines.map((name) => (
                  <option key={name}>{name}</option>
                ))}
              </select>
            </label>
          )}
          <span class={styles.status}>
            {[
              progress,
              latest?.observed_at && 'Last capture ' + stamp(latest.observed_at),
            ]
              .filter(Boolean)
              .join(' · ')}
          </span>
          {view === 'pages' && (
            <>
              <button onClick={capture} disabled={!local || !!busy}>
                Capture now
              </button>
              <button
                title="Remove duplicate tabs"
                aria-label="Remove duplicates…"
                disabled={!canPark}
                onClick={() => void prepareDedup().catch(report)}
              >
                <CopyMinus size={16} />
              </button>
            </>
          )}
          {local && currentOperation ? (
            view !== 'sessions' && (
              <Link class={styles.primary} href="/tabs?view=sessions">
                <Archive size={16} />
                View current operation
              </Link>
            )
          ) : (
            <button class={styles.primary} disabled={!canPark} onClick={prepare}>
              <Archive size={16} />
              Park tabs…
            </button>
          )}
        </div>
      </header>
      {machine && !local && (
        <p>
          Viewing another Mac’s saved observations. Chrome controls are
          available on its machine.
        </p>
      )}
      {(error || loadError) && <p role="alert">{error || loadError}</p>}
      {latest?.latest_attempt &&
        ['denied', 'error'].includes(latest.latest_attempt.outcome) && (
          <p role="status">
            {latest.latest_attempt.message || 'The latest capture failed.'}{' '}
            Showing the last successful capture.
          </p>
        )}
      {notice && <p role="status">{notice}</p>}
      {view === 'collections' ? (
        <BrowserTabCollections
          key={machine}
          machine={machine}
          topics={topics}
          library={pages}
          catalogVersion={latest?.library_version || latest?.id || ''}
          selected={query.get('collection') || undefined}
          onSelect={collections}
          request={request}
          save={save}
          revision={revision}
          onMakeSession={(ids, name) => {
            if (local) setDestination({ ids, name })
            else
              setError('Create a session on the Mac that captured these pages.')
          }}
        />
      ) : (
        view !== 'sessions' && (
          <BrowserTabPages
            key={machine}
            machine={machine}
            pages={latest ? pages : null}
            collections={topics}
            canControl={local}
            onGo={focusTab}
            onManageCollections={collections}
            onAddToSession={(ids) => setDestination({ ids })}
            onPlace={(ids, id) =>
              save('/collections/place', { collection_id: id, page_ids: ids })
            }
            onUndoPlace={(ids, id, token) =>
              save('/collections/remove', {
                collection_id: id,
                page_ids: ids,
                undo_token: token,
              })
            }
            onDelete={(ids) =>
              save('/library/delete', { machine, page_ids: ids })
            }
            onUndoDelete={(token) =>
              save('/library/undo', { machine, undo_token: token })
            }
          />
        )
      )}
      <div class={parkingStyles.page + ' ' + styles.parkingShell}>
        <BrowserTabParking
          key={machine}
          machine={machine}
          revision={revision}
          collections={topics}
          visible={view === 'sessions'}
          data={parking}
          busy={!!busy}
          local={local}
          act={parkingAction}
          request={request}
          onPrepare={prepare}
        />
        {dedup && (
          <TabDedupPreview
            key={dedup.id}
            preview={dedup}
            busy={!!busy}
            onCancel={() => {
              setDedup(null)
              void request('/dedup/cancel', { id: dedup.id }).catch(report)
            }}
            onConfirm={async (id) => {
              const result = await save('/dedup/confirm', { id })
              setDedup(null)
              setNotice(result.message)
            }}
            onRefresh={prepareDedup}
          />
        )}
      </div>
      {destination && (
        <SessionDestination
          machine={machine}
          pageIds={destination.ids}
          suggestedName={destination.name}
          request={request}
          save={save}
          onClose={() => setDestination(null)}
          onSaved={(id) => {
            setDestination(null)
            setNotice('Pages saved to session.')
            navigate(
              '/tabs?' + new URLSearchParams({ view: 'sessions', session: id }),
            )
          }}
        />
      )}
    </main>
  )
}
