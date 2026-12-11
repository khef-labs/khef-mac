import { useEffect, useRef, useState } from 'preact/hooks'
import { GripVertical } from 'lucide-preact'
import { useLocation, useSearch } from 'wouter-preact'
import { ConfirmModal } from '../../components/ui'
import { counted } from './types'
import { TabsViewHeading } from './TabsViewHeading'
import styles from './SavedSessions.module.css'

interface SavedTab {
  id: string
  state_id: string
  page_id: string
  title: string
  url: string
  position: number
}
interface SavedWindow {
  id: string
  name: string
  position: number
  tabs: SavedTab[]
}
interface SavedSession {
  id: string
  kind: 'custom' | 'parked'
  machine: string
  name: string
  notes: string
  labels: string[]
  created_at: string
  updated_at: string
  kept_count: number
  restore_count: number
  last_restored_at: string | null
  windows: SavedWindow[]
}
const date = (value: string) =>
  new Date(value).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })
const name = (session: SavedSession) => session.name || date(session.created_at)
function bucket(value: string) {
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  const day = new Date(value)
  day.setHours(0, 0, 0, 0)
  const days = Math.round((today.getTime() - day.getTime()) / 86400000)
  return days === 0
    ? 'Today'
    : days === 1
      ? 'Yesterday'
      : days < 7
        ? 'Earlier this week'
        : 'Earlier'
}
export function SavedSessions({
  machine,
  revision,
  local,
  request,
}: {
  machine: string
  revision: number
  local: boolean
  request: (path: string, body?: unknown) => Promise<any>
}) {
  const [sessions, setSessions] = useState<SavedSession[]>([])
  const selected = new URLSearchParams(useSearch()).get('session') || ''
  const [, navigate] = useLocation()
  const setSelected = (id: string) =>
    navigate(
      '/tabs?' + new URLSearchParams({ view: 'sessions', session: id }),
      { replace: true },
    )
  const [query, setQuery] = useState(''),
    [kind, setKind] = useState('all')
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(false)
  const [draft, setDraft] = useState({ name: '', notes: '' })
  const [label, setLabel] = useState('')
  const [version, setVersion] = useState(0)
  const [create, setCreate] = useState(false),
    [newName, setNewName] = useState('')
  const [deleting, setDeleting] = useState<SavedSession | null>(null)
  const [restore, setRestore] = useState<{
    session: SavedSession
    window?: SavedWindow
    requestId: string
  } | null>(null)
  const [mode, setMode] = useState('new_windows')
  const [showAll, setShowAll] = useState<Record<string, boolean>>({})
  const [restoreSubmitted, setRestoreSubmitted] = useState(false)
  const [adding, setAdding] = useState<SavedWindow | null>(null)
  const [pages, setPages] = useState<
    { page_id: string; title: string; url: string }[]
  >([])
  const [pageQuery, setPageQuery] = useState(''),
    [chosen, setChosen] = useState(new Set<string>())
  const [removed, setRemoved] = useState<{
    sessionId: string
    tab: SavedTab
  } | null>(null)
  const lock = useRef(false),
    generation = useRef(0)
  const drag = useRef<{ session: string; window: string; tab?: string } | null>(
    null,
  )
  const [dropTarget, setDropTarget] = useState('')
  const [loading, setLoading] = useState(true)
  const [readError, setReadError] = useState('')
  const [addingSession, setAddingSession] = useState('')
  const search = query.trim().toLocaleLowerCase()
  const filtered = sessions.filter(
    (session) =>
      (kind === 'all' || session.kind === kind) &&
      (!search ||
        [
          name(session),
          session.notes,
          ...session.labels,
          date(session.created_at),
          ...session.windows.flatMap((window) =>
            window.tabs.map((tab) => tab.title + ' ' + tab.url),
          ),
        ]
          .join(' ')
          .toLocaleLowerCase()
          .includes(search)),
  )
  const current =
    filtered.find((session) => session.id === selected) || filtered[0]
  const previous = useRef<{ id: string; name: string; notes: string } | null>(
    null,
  )
  useEffect(() => {
    if (!current) {
      previous.current = null
      return
    }
    const stored = previous.current
    if (current.id !== stored?.id) {
      setDraft({ name: current.name, notes: current.notes })
      setLabel('')
      setRemoved(null)
    } else {
      setDraft((value) => ({
        name: value.name === stored.name ? current.name : value.name,
        notes: value.notes === stored.notes ? current.notes : value.notes,
      }))
    }
    previous.current = {
      id: current.id,
      name: current.name,
      notes: current.notes,
    }
  }, [current?.id, current?.name, current?.notes])
  useEffect(() => {
    let live = true,
      pending = false
    const epoch = ++generation.current
    async function load() {
      if (pending || lock.current) return
      pending = true
      try {
        const result = await request(
          '/sessions?' + new URLSearchParams({ machine }),
        )
        if (live && epoch === generation.current && !lock.current) {
          if (!Array.isArray(result.sessions))
            throw Error('Could not load saved sessions.')
          setSessions(result.sessions)
          setReadError('')
          setLoading(false)
        }
      } catch (error) {
        if (live && epoch === generation.current) {
          setReadError((error as Error).message)
          setLoading(false)
        }
      } finally {
        pending = false
      }
    }
    void load()
    const timer = setInterval(load, 3000)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [machine, revision, version])
  async function mutate(body: Record<string, unknown>) {
    if (lock.current || !local) return null
    lock.current = true
    setBusy(true)
    setError('')
    generation.current++
    try {
      const result = await request('/sessions', body)
      return result
    } catch (error) {
      setError((error as Error).message)
      return null
    } finally {
      lock.current = false
      setBusy(false)
      setVersion((value) => value + 1)
    }
  }
  async function addPages(window: SavedWindow) {
    setAddingSession(current.id)
    setAdding(window)
    setPages([])
    setPageQuery('')
    setChosen(new Set())
    setError('')
    try {
      const result = await request(
        '/latest?' +
          new URLSearchParams({ machine, library_since: 'sessions-picker' }),
      )
      setPages(result.library || [])
    } catch (error) {
      setError((error as Error).message)
    }
  }
  const buckets = [
    ...new Set(filtered.map((session) => bucket(session.created_at))),
  ]
  const disabled = busy || !local
  const dialogOpen = !!(create || restore || adding || deleting)
  const dialogError = error && <p role="alert">{error}</p>
  function dragProps(window: SavedWindow, tab?: SavedTab) {
    const token = window.id + ':' + (tab?.id || '')
    return {
      onDragOver(event: DragEvent) {
        const from = drag.current
        if (
          disabled ||
          !from ||
          from.session !== current.id ||
          (tab && !from.tab)
        )
          return
        event.stopPropagation()
        event.preventDefault()
        setDropTarget(token)
      },
      'data-drop': dropTarget === token || undefined,
      onDrop(event: DragEvent) {
        const from = drag.current
        if (
          disabled ||
          !from ||
          from.session !== current.id ||
          (tab && !from.tab)
        )
          return
        event.preventDefault()
        event.stopPropagation()
        setDropTarget('')
        drag.current = null
        if (from.tab) {
          if (from.tab === tab?.id) return
          const position = tab
            ? window.tabs.findIndex((t) => t.id === tab.id) + 1
            : window.tabs.length + (from.window === window.id ? 0 : 1)
          void mutate({
            action: 'move-tab',
            id: current.id,
            window_id: window.id,
            tab_id: from.tab,
            position,
          })
        } else if (from.window !== window.id) {
          void mutate({
            action: 'move-window',
            id: current.id,
            window_id: from.window,
            position: current.windows.findIndex((w) => w.id === window.id) + 1,
          })
        }
      },
    }
  }
  function grip(window: SavedWindow, tab?: SavedTab) {
    return (
      <span
        class={styles.grip}
        draggable={!disabled}
        title={
          tab
            ? 'Drag tab to reorder or move to another window'
            : 'Drag window to reorder'
        }
        onDragStart={(e) => {
          if (!e.dataTransfer) return
          drag.current = {
            session: current.id,
            window: window.id,
            tab: tab?.id,
          }
          e.dataTransfer.setData(
            'application/khef-session-item',
            tab?.id || window.id,
          )
        }}
        onDragEnd={() => {
          drag.current = null
          setDropTarget('')
        }}
      >
        <GripVertical size={16} aria-hidden="true" />
      </span>
    )
  }
  return (
    <section class={styles.root} aria-label="Saved sessions">
      <header class={styles.heading}>
        <TabsViewHeading title="Sessions" description="A session saves tabs across windows. Park tabs to create one, or build your own." />
        <button
          disabled={disabled}
          onClick={() => {
            setError('')
            setNewName('')
            setCreate(true)
          }}
        >
          New session
        </button>
      </header>
      {!dialogOpen && dialogError}
      {readError && <p role="alert">{readError}</p>}
      <div class={styles.layout}>
        <aside class={styles.sidebar}>
          <label>
            Search sessions
            <input
              type="search"
              value={query}
              onInput={(event) => setQuery(event.currentTarget.value)}
            />
          </label>
          <div class={styles.filters} aria-label="Session kinds">
            {[
              ['all', 'All'],
              ['parked', 'Parked'],
              ['custom', 'Made by you'],
            ].map(([value, label]) => (
              <button
                aria-pressed={kind === value}
                onClick={() => setKind(value)}
              >
                {label}
              </button>
            ))}
          </div>
          {!loading && !readError && !filtered.length && (
            <p>
              {search || kind !== 'all'
                ? 'No sessions match this search.'
                : 'No saved sessions yet.'}
            </p>
          )}
          {buckets.map((group) => (
            <div key={group}>
              <h3>{group}</h3>
              {filtered
                .filter((session) => bucket(session.created_at) === group)
                .map((session) => (
                  <button
                    key={session.id}
                    class={styles.sessionChoice}
                    aria-pressed={current?.id === session.id}
                    onClick={() => {
                      setSelected(session.id)
                      setError('')
                    }}
                  >
                    <strong>{name(session)}</strong>
                    <small>
                      {session.kind === 'parked' ? 'Parked' : 'Yours'} ·{' '}
                      {counted(
                        session.windows.reduce(
                          (n, window) => n + window.tabs.length,
                          0,
                        ),
                        'tab',
                      )}{' '}
                      · {counted(session.windows.length, 'window')}
                    </small>
                    <span>{session.labels.join(' · ')}</span>
                  </button>
                ))}
            </div>
          ))}
        </aside>
        <div class={styles.detail}>
          {loading && <p role="status">Loading sessions…</p>}
          {current ? (
            <>
              <header class={styles.detailHeading}>
                <span>
                  {current.kind === 'parked'
                    ? 'Parked session'
                    : 'Your session'}{' '}
                  · {date(current.created_at)}
                </span>
                <label>
                  Session name
                  <input
                    value={draft.name}
                    placeholder={date(current.created_at)}
                    disabled={disabled}
                    onInput={(event) =>
                      setDraft({ ...draft, name: event.currentTarget.value })
                    }
                    maxLength={160}
                  />
                </label>
                <label class={styles.notes}>
                  Notes
                  <textarea
                    value={draft.notes}
                    disabled={disabled}
                    onInput={(event) =>
                      setDraft({ ...draft, notes: event.currentTarget.value })
                    }
                    maxLength={10000}
                  />
                </label>
                <div class={styles.actions}>
                  <button
                    disabled={
                      disabled ||
                      (draft.name === current.name &&
                        draft.notes === current.notes)
                    }
                    onClick={() =>
                      mutate({ action: 'update', id: current.id, ...draft })
                    }
                  >
                    Save details
                  </button>
                  <button
                    disabled={
                      disabled ||
                      !current.windows.some((window) => window.tabs.length)
                    }
                    onClick={() => {
                      setError('')
                      setRestoreSubmitted(false)
                      setMode('new_windows')
                      setRestore({
                        session: current,
                        requestId: crypto.randomUUID(),
                      })
                    }}
                  >
                    Restore…
                  </button>
                  <button
                    disabled={disabled}
                    onClick={async () => {
                      const result = await mutate({
                        action: 'copy',
                        id: current.id,
                      })
                      if (result) setSelected(result.id)
                    }}
                  >
                    Copy as new session
                  </button>
                  <button
                    disabled={disabled}
                    onClick={() => {
                      setError('')
                      setDeleting(current)
                    }}
                  >
                    Delete session…
                  </button>
                </div>
                <div class={styles.labels}>
                  {current.labels.map((value) => (
                    <span>
                      {value}{' '}
                      <button
                        aria-label={'Remove label ' + value}
                        disabled={disabled}
                        onClick={() =>
                          mutate({
                            action: 'update',
                            id: current.id,
                            labels: current.labels.filter(
                              (label) => label !== value,
                            ),
                          })
                        }
                      >
                        ×
                      </button>
                    </span>
                  ))}
                  <form
                    onSubmit={async (event) => {
                      event.preventDefault()
                      if (
                        label.trim() &&
                        (await mutate({
                          action: 'update',
                          id: current.id,
                          labels: [...current.labels, label.trim()],
                        }))
                      )
                        setLabel('')
                    }}
                  >
                    <input
                      aria-label="New session label"
                      placeholder="Label"
                      value={label}
                      maxLength={60}
                      disabled={disabled}
                      onInput={(event) => setLabel(event.currentTarget.value)}
                    />
                    <button disabled={disabled || !label.trim()}>
                      Add label
                    </button>
                  </form>
                </div>
                <small>
                  {current.restore_count
                    ? `Restored ${current.restore_count} ${current.restore_count === 1 ? 'time' : 'times'} · last ${date(current.last_restored_at!)}`
                    : 'Never restored'}
                </small>
              </header>
              {removed?.sessionId === current.id && (
                <p role="status">
                  Removed “{removed.tab.title || removed.tab.url}” from this
                  session.{' '}
                  <button
                    disabled={disabled}
                    onClick={async () => {
                      if (
                        await mutate({
                          action: 'undo-remove-tab',
                          id: removed.sessionId,
                          tab_id: removed.tab.id,
                        })
                      )
                        setRemoved(null)
                    }}
                  >
                    Undo
                  </button>
                </p>
              )}
              <div class={styles.windows}>
                {current.windows.map((window, index) => (
                  <section
                    class={styles.window}
                    key={window.id}
                    {...dragProps(window)}
                    aria-label={window.name || 'Window ' + (index + 1)}
                  >
                    <header>
                      <h3>
                        {grip(window)}
                        {window.name || 'Window ' + (index + 1)}{' '}
                        <small>{counted(window.tabs.length, 'tab')}</small>
                      </h3>
                      <div class={styles.actions}>
                        <button
                          aria-label={'Move window ' + (index + 1) + ' up'}
                          disabled={disabled || !index}
                          onClick={() =>
                            mutate({
                              action: 'move-window',
                              id: current.id,
                              window_id: window.id,
                              position: index,
                            })
                          }
                        >
                          ↑
                        </button>
                        <button
                          aria-label={'Move window ' + (index + 1) + ' down'}
                          disabled={
                            disabled || index === current.windows.length - 1
                          }
                          onClick={() =>
                            mutate({
                              action: 'move-window',
                              id: current.id,
                              window_id: window.id,
                              position: index + 2,
                            })
                          }
                        >
                          ↓
                        </button>
                        <button
                          disabled={disabled}
                          onClick={() => addPages(window)}
                        >
                          Add pages…
                        </button>
                        <button
                          disabled={disabled || !window.tabs.length}
                          onClick={() => {
                            setError('')
                            setRestoreSubmitted(false)
                            setMode('new_windows')
                            setRestore({
                              session: current,
                              window,
                              requestId: crypto.randomUUID(),
                            })
                          }}
                        >
                          Restore window…
                        </button>
                      </div>
                    </header>
                    <ol>
                      {(showAll[window.id]
                        ? window.tabs
                        : window.tabs.slice(0, 6)
                      ).map((tab, index) => (
                        <li
                          key={tab.id}
                          class={styles.tab}
                          {...dragProps(window, tab)}
                        >
                          {grip(window, tab)}
                          <div class={styles.tabText}>
                            <a
                              href={
                                /^(https?:|file:)/i.test(tab.url)
                                  ? tab.url
                                  : undefined
                              }
                              target="_blank"
                              rel="noreferrer"
                            >
                              {tab.title || tab.url}
                            </a>
                            <small title={tab.url}>{tab.url}</small>
                          </div>
                          <div class={styles.actions}>
                            <button
                              disabled={disabled || !index}
                              aria-label={'Move ' + tab.title + ' up'}
                              onClick={() =>
                                mutate({
                                  action: 'move-tab',
                                  id: current.id,
                                  tab_id: tab.id,
                                  position: index,
                                })
                              }
                            >
                              ↑
                            </button>
                            <button
                              disabled={
                                disabled || index === window.tabs.length - 1
                              }
                              aria-label={'Move ' + tab.title + ' down'}
                              onClick={() =>
                                mutate({
                                  action: 'move-tab',
                                  id: current.id,
                                  tab_id: tab.id,
                                  position: index + 2,
                                })
                              }
                            >
                              ↓
                            </button>
                            {current.windows.length > 1 && (
                              <select
                                aria-label={'Move ' + tab.title + ' to window'}
                                value={window.id}
                                disabled={disabled}
                                onChange={(event) => {
                                  void mutate({
                                    action: 'move-tab',
                                    id: current.id,
                                    tab_id: tab.id,
                                    window_id: event.currentTarget.value,
                                    position: 1,
                                  })
                                }}
                              >
                                {current.windows.map((target, index) => (
                                  <option value={target.id}>
                                    {target.name || 'Window ' + (index + 1)}
                                  </option>
                                ))}
                              </select>
                            )}
                            <button
                              disabled={disabled}
                              aria-label={
                                'Remove ' +
                                (tab.title || tab.url) +
                                ' from session'
                              }
                              onClick={async () => {
                                if (
                                  await mutate({
                                    action: 'remove-tab',
                                    id: current.id,
                                    tab_id: tab.id,
                                  })
                                )
                                  setRemoved({ sessionId: current.id, tab })
                              }}
                            >
                              ×
                            </button>
                          </div>
                        </li>
                      ))}
                    </ol>
                    {window.tabs.length > 6 && (
                      <button
                        type="button"
                        class={styles.more}
                        aria-expanded={!!showAll[window.id]}
                        onClick={() =>
                          setShowAll((prev) => ({
                            ...prev,
                            [window.id]: !prev[window.id],
                          }))
                        }
                      >
                        {showAll[window.id]
                          ? 'Show fewer'
                          : 'Show ' +
                            counted(window.tabs.length - 6, 'more tab')}
                      </button>
                    )}
                  </section>
                ))}
              </div>
              <button
                disabled={disabled || current.windows.length >= 200}
                onClick={() => mutate({ action: 'add-window', id: current.id })}
              >
                Add a window
              </button>
              {!!current.kept_count && (
                <p>
                  {counted(current.kept_count, 'tab')} stayed open when this was
                  parked. They aren’t part of the session.
                </p>
              )}
            </>
          ) : (
            !loading &&
            !readError &&
            !sessions.length && (
              <p>Park tabs or create a session to save an arrangement.</p>
            )
          )}
        </div>
      </div>
      {create && (
        <ConfirmModal
          title="New session"
          message="Build a reusable arrangement without closing Chrome tabs."
          confirmLabel="Create session"
          confirmDisabled={disabled}
          cancelDisabled={busy}
          onCancel={() => setCreate(false)}
          onConfirm={async () => {
            const result = await mutate({ action: 'create', name: newName })
            if (result) {
              setSelected(result.id)
              setCreate(false)
            }
          }}
        >
          <label>
            Session name
            <input
              autoFocus
              maxLength={160}
              value={newName}
              onInput={(event) => setNewName(event.currentTarget.value)}
            />
          </label>
          {dialogError}
        </ConfirmModal>
      )}
      {deleting && (
        <ConfirmModal
          title="Delete session?"
          message={
            'Delete “' +
            name(deleting) +
            '” and its saved arrangement? Captured pages and open Chrome tabs stay available.'
          }
          confirmLabel="Delete session"
          variant="danger"
          confirmDisabled={disabled}
          cancelDisabled={busy}
          onCancel={() => setDeleting(null)}
          onConfirm={async () => {
            if (await mutate({ action: 'delete', id: deleting.id }))
              setDeleting(null)
          }}
        >
          {dialogError}
        </ConfirmModal>
      )}
      {restore && (
        <ConfirmModal
          title="Restore session?"
          message={
            'Restore ' +
            (restore.window
              ? restore.window.name || 'this window'
              : name(restore.session)) +
            '. Already-open exact addresses are reused. The saved session remains available for later restores.'
          }
          confirmLabel="Restore"
          confirmDisabled={disabled}
          cancelDisabled={busy}
          onCancel={() => setRestore(null)}
          onConfirm={async () => {
            setRestoreSubmitted(true)
            if (
              await mutate({
                action: 'restore',
                id: restore.session.id,
                window_id: restore.window?.id,
                mode,
                request_id: restore.requestId,
              })
            ) {
              setRestore(null)
            }
          }}
        >
          <label>
            Open in
            <select
              aria-label="Open in"
              value={mode}
              disabled={busy || restoreSubmitted}
              onChange={(event) => setMode(event.currentTarget.value)}
            >
              <option value="new_windows">New windows</option>
              <option value="current_window">Current Chrome window</option>
            </select>
          </label>
          {dialogError}
        </ConfirmModal>
      )}
      {adding && (
        <ConfirmModal
          title="Add pages to session"
          message="Saved addresses will stay in this session when the captured library changes."
          confirmLabel={'Add ' + counted(chosen.size, 'page')}
          confirmDisabled={disabled || !chosen.size}
          cancelDisabled={busy}
          onCancel={() => setAdding(null)}
          onConfirm={async () => {
            if (
              await mutate({
                action: 'add-tabs',
                id: addingSession,
                window_id: adding.id,
                page_ids: [...chosen],
              })
            )
              setAdding(null)
          }}
        >
          <label>
            Find pages
            <input
              type="search"
              value={pageQuery}
              onInput={(event) => setPageQuery(event.currentTarget.value)}
            />
          </label>
          <div class={styles.picker}>
            {pages
              .filter((page) =>
                `${page.title} ${page.url}`
                  .toLocaleLowerCase()
                  .includes(pageQuery.toLocaleLowerCase()),
              )
              .map((page) => (
                <label>
                  <input
                    type="checkbox"
                    checked={chosen.has(page.page_id)}
                    onChange={(event) => {
                      const next = new Set(chosen)
                      if (event.currentTarget.checked) next.add(page.page_id)
                      else next.delete(page.page_id)
                      setChosen(next)
                    }}
                  />
                  <span>
                    {page.title || page.url}
                    <small>{page.url}</small>
                  </span>
                </label>
              ))}
          </div>
          {dialogError}
        </ConfirmModal>
      )}
    </section>
  )
}
