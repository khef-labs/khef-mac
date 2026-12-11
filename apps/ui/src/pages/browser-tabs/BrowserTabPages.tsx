import { useEffect, useMemo, useRef, useState } from 'preact/hooks'
import { Folder, Search } from 'lucide-preact'
import { ConfirmModal } from '../../components/ui'
import { CapturedPageList, type PageGrouping } from './CapturedPageList'
import { counted, type Tab, type Topic } from './types'
import { TabsViewHeading } from './TabsViewHeading'
import styles from './BrowserTabPages.module.css'

export interface CapturedPage extends Tab {
  first_seen_at?: string
  last_seen_at?: string
  seen_count?: number
  is_open: boolean
}

interface PagesProps {
  machine: string
  pages: CapturedPage[] | null
  collections: Topic[]
  onPlace: (
    pageIds: string[],
    collectionId: string,
  ) => Promise<{ inserted: string[]; undo_token: string }>
  onUndoPlace?: (
    pageIds: string[],
    collectionId: string,
    token: string,
  ) => Promise<unknown>
  onAddToSession: (pageIds: string[]) => void
  onDelete: (
    pageIds: string[],
  ) => Promise<{ removed: number; undo_token: string }>
  onUndoDelete?: (token: string) => Promise<unknown>
  onManageCollections: (collectionId?: string) => void
  onGo: (tab: Tab) => void
  canControl: boolean
}

export interface PageActions {
  place: (ids: string[]) => void
  addToSession: (ids: string[]) => void
  remove: (ids: string[]) => void
}

function orderedCollections(collections: Topic[]) {
  const byParent = new Map<string | null, Topic[]>()
  for (const item of collections) {
    const siblings = byParent.get(item.parent_id) || []
    siblings.push(item)
    byParent.set(item.parent_id, siblings)
  }
  const list: { item: Topic; depth: number }[] = []
  function visit(parent: string | null, depth: number) {
    const children = byParent.get(parent) || []
    for (const item of children.sort(
      (a, b) => a.position - b.position || a.name.localeCompare(b.name),
    )) {
      list.push({ item, depth })
      visit(item.id, depth + 1)
    }
  }
  visit(null, 0)
  return list
}

const pageFilters = [
  ['all', 'All'],
  ['open', 'Open now'],
  ['loose', 'Not in a collection'],
] as const
const groupings = [
  ['site', 'Site'],
  ['seen', 'Last seen'],
  ['none', 'None'],
] as const

export function BrowserTabPages(props: PagesProps) {
  return <PagesLibrary key={props.machine} {...props} />
}

function PagesLibrary({
  machine,
  pages,
  collections,
  canControl,
  onPlace,
  onUndoPlace,
  onAddToSession,
  onDelete,
  onUndoDelete,
  onManageCollections,
  onGo,
}: PagesProps) {
  const [query, setQuery] = useState('')
  const [grouping, setGrouping] = useState<PageGrouping>('site')
  const [groupControls, setGroupControls] = useState<HTMLDivElement | null>(
    null,
  )
  const [filter, setFilter] = useState<(typeof pageFilters)[number][0]>('all')
  const [selection, setSelection] = useState<string[]>([])
  const [picking, setPicking] = useState(false)
  const [deleting, setDeleting] = useState<string[] | null>(null)
  const [message, setMessage] = useState<{
    text: string
    undo?: () => Promise<unknown>
  } | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const pending = useRef(false)
  const draggedPages = useRef<string[]>([])
  const [dropFolder, setDropFolder] = useState<string | null>(null)
  const picker = useRef<HTMLElement>(null)
  const searchInput = useRef<HTMLInputElement>(null)

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (
        event.key !== '/' ||
        event.ctrlKey ||
        event.altKey ||
        event.metaKey ||
        document.querySelector('[aria-modal="true"]') ||
        (event.target instanceof HTMLElement &&
          event.target.closest(
            'input,textarea,select,[contenteditable="true"]',
          ))
      )
        return
      event.preventDefault()
      searchInput.current?.focus()
    }
    window.addEventListener('keydown', shortcut)
    return () => window.removeEventListener('keydown', shortcut)
  }, [])
  useEffect(() => {
    if (picking)
      picker.current
        ?.querySelector<HTMLButtonElement>('[data-collection]')
        ?.focus()
  }, [picking])

  const library = pages || []
  const byId = useMemo(
    () => new Map(pages?.map((page) => [String(page.page_id), page])),
    [pages],
  )
  const selected = selection.filter((id) => byId.has(id))
  const selectedHasOpen = selected.some((id) => byId.get(id)?.is_open)
  const folders = useMemo(() => orderedCollections(collections), [collections])
  const firstSeen = useMemo(
    () =>
      pages?.reduce<string | undefined>(
        (first, p) =>
          p.first_seen_at && (!first || p.first_seen_at < first)
            ? p.first_seen_at
            : first,
        undefined,
      ),
    [pages],
  )
  const sites = useMemo(
    () => new Set(pages?.map((page) => page.host || 'Other')).size,
    [pages],
  )
  const term = query.trim().toLowerCase()
  const matches = library.filter(
    (page) =>
      (!term ||
        [page.title, page.url, ...(page.topics || []).map((t) => t.name)].some(
          (text) => text.toLowerCase().includes(term),
        )) &&
      (filter !== 'open' || page.is_open) &&
      (filter !== 'loose' || !page.topics?.length),
  )

  async function run(operation: () => Promise<void>) {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    setError('')
    try {
      await operation()
    } catch (e) {
      setError((e as Error).message || 'The change could not be saved.')
    } finally {
      pending.current = false
      setBusy(false)
    }
  }

  function place(ids: string[], folder: Topic) {
    if (!ids.length || !canControl) return
    void run(async () => {
      const { inserted, undo_token } = await onPlace(ids, String(folder.id))
      setMessage({
        text: inserted.length
          ? `Placed ${counted(inserted.length, 'page')} in ${folder.name}.`
          : `Already in ${folder.name}.`,
        undo:
          inserted.length && undo_token && onUndoPlace
            ? () => onUndoPlace(inserted, String(folder.id), undo_token)
            : undefined,
      })
      setPicking(false)
      setSelection([])
    })
  }

  const actions: PageActions = {
    place(ids) {
      setSelection(ids)
      setPicking(true)
      setMessage(null)
    },
    addToSession: onAddToSession,
    remove(ids) {
      setError('')
      setDeleting(ids)
    },
  }
  function toggle(id: string) {
    setMessage(null)
    setPicking(false)
    setSelection((current) =>
      current.includes(id)
        ? current.filter((item) => item !== id)
        : [...current, id],
    )
  }

  return (
    <>
      <section class={styles.pages} aria-labelledby="tabs-pages-heading">
        <header class={styles.heading}>
          <TabsViewHeading
            id="tabs-pages-heading"
            title="Pages"
            description="Every page you’ve had open, listed once."
          />
          {pages && (
            <small>
              {counted(library.length, 'page')} · {counted(sites, 'site')}
              {firstSeen && (
                <>
                  {' '}
                  · first seen{' '}
                  {new Date(firstSeen).toLocaleDateString(undefined, {
                    month: 'short',
                    day: 'numeric',
                    year: 'numeric',
                  })}
                </>
              )}
            </small>
          )}
        </header>
        <label class={styles.search}>
          <Search size={17} aria-hidden="true" />
          <input
            ref={searchInput}
            type="search"
            aria-label="Search pages"
            placeholder="Search titles and addresses"
            value={query}
            onInput={(event) => setQuery(event.currentTarget.value)}
          />
          <kbd>/</kbd>
        </label>
        <div class={styles.filters}>
          <div class={styles.groupingTools}>
            <div class={styles.grouping} role="group" aria-label="Group by">
              {groupings.map(([key, label]) => (
                <button
                  key={key}
                  aria-pressed={grouping === key}
                  onClick={() => setGrouping(key)}
                >
                  {label}
                </button>
              ))}
            </div>
            <div class={styles.groupControls} ref={setGroupControls} />
          </div>
          <div class={styles.pills} role="group" aria-label="Show">
            {pageFilters.map(([key, label]) => (
              <button
                key={key}
                aria-pressed={filter === key}
                onClick={() => setFilter(key)}
              >
                {label}
              </button>
            ))}
          </div>
          {pages && (
            <small>
              {matches.length} of {pages.length} shown
            </small>
          )}
        </div>
        {error && !deleting && (
          <p class={styles.error} role="alert">
            {error}
          </p>
        )}
        <div class={styles.layout}>
          <div class={styles.listPanel}>
            {!!selected.length && (
              <div class={styles.selection}>
                <strong>
                  {picking
                    ? counted(selected.length, 'page') + ' ready to place'
                    : selected.length + ' selected'}
                </strong>
                {picking ? (
                  <>
                    <span>Choose a collection.</span>
                    <button onClick={() => setPicking(false)}>Cancel</button>
                  </>
                ) : (
                  <>
                    <button
                      disabled={!canControl || busy || !folders.length}
                      onClick={() => actions.place(selected)}
                    >
                      Place in collection…
                    </button>
                    <button
                      disabled={!canControl || busy}
                      onClick={() => actions.addToSession(selected)}
                    >
                      Add to session…
                    </button>
                    <button
                      disabled={!canControl || busy || selectedHasOpen}
                      title={
                        selectedHasOpen
                          ? 'Close selected open tabs before deleting their pages'
                          : undefined
                      }
                      onClick={() => actions.remove(selected)}
                    >
                      Delete…
                    </button>
                    <button onClick={() => setSelection([])}>Clear</button>
                  </>
                )}
              </div>
            )}
            {message && (
              <div role="status" class={styles.feedback}>
                {message.text}
                {message.undo && (
                  <button
                    disabled={busy || !canControl}
                    onClick={() =>
                      void run(async () => {
                        await message.undo!()
                        setMessage({ text: 'Change undone.' })
                      })
                    }
                  >
                    Undo
                  </button>
                )}
              </div>
            )}
            {matches.length ? (
              <CapturedPageList
                controlsTarget={groupControls}
                machine={machine}
                library={library}
                matches={matches}
                grouping={grouping}
                selected={selected}
                onSelect={toggle}
                onGo={onGo}
                canControl={canControl && !busy}
                actions={actions}
                hasFolders={!!folders.length}
                onError={setError}
                onDragPages={(ids) => {
                  draggedPages.current = ids
                  setDropFolder(null)
                }}
              />
            ) : (
              <p class={styles.empty} role="status">
                {!pages
                  ? 'Loading pages…'
                  : library.length
                    ? 'No pages match.'
                    : 'No captured pages yet.'}
              </p>
            )}
          </div>
          <aside
            ref={picker}
            class={styles.collections}
            data-picking={(picking && !!selected.length) || undefined}
            aria-label="Collections"
          >
            <header>
              <h2>Collections</h2>
              <button onClick={() => onManageCollections()}>Manage</button>
            </header>
            {folders.map(({ item, depth }) => (
              <button
                key={item.id}
                class={styles.folder}
                data-collection={item.id}
                disabled={busy}
                data-over={dropFolder === item.id || undefined}
                style={{ paddingInlineStart: 10 + Math.min(depth, 5) * 14 }}
                onDragOver={(event) => {
                  if (!canControl || busy || !draggedPages.current.length)
                    return
                  event.preventDefault()
                  setDropFolder(item.id)
                }}
                onDragLeave={() => setDropFolder(null)}
                onDrop={(event) => {
                  const ids = draggedPages.current
                  if (!canControl || !ids.length) return
                  event.preventDefault()
                  draggedPages.current = []
                  setDropFolder(null)
                  place(ids, item)
                }}
                onClick={() =>
                  picking && selected.length
                    ? place(selected, item)
                    : onManageCollections(String(item.id))
                }
              >
                <Folder size={16} aria-hidden="true" />
                <span>{item.name}</span>
                <small>
                  {picking && selected.length ? 'Place here' : item.page_count}
                </small>
              </button>
            ))}
            <p>
              {folders.length
                ? 'Drag pages here or select them and choose Place in collection.'
                : 'Create a collection to organize your pages.'}
            </p>
          </aside>
        </div>
      </section>
      {deleting && (
        <ConfirmModal
          title={`Delete ${counted(deleting.length, 'page')}?`}
          message="Remove these pages from this Mac’s library? Pages absent from every Mac also leave their collections. Reopening a page can add it to a future capture."
          confirmLabel="Delete"
          variant="danger"
          confirmDisabled={
            busy || !canControl || deleting.some((id) => byId.get(id)?.is_open)
          }
          cancelDisabled={busy}
          onCancel={() => {
            setDeleting(null)
            setError('')
          }}
          onConfirm={() =>
            run(async () => {
              const result = await onDelete(deleting)
              setMessage({
                text: `Deleted ${counted(result.removed, 'page')}.`,
                undo: onUndoDelete
                  ? () => onUndoDelete(result.undo_token)
                  : undefined,
              })
              setSelection([])
              setPicking(false)
              setDeleting(null)
            })
          }
        >
          {error && <p role="alert">{error}</p>}
        </ConfirmModal>
      )}
    </>
  )
}
