import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import {
  ChevronRight,
  Folder,
  FolderOpen,
  GripVertical,
  MoreHorizontal,
  Plus,
  Search,
} from 'lucide-preact'
import { ConfirmModal } from '../../components/ui'
import type { Tab, Topic } from './types'
import { TabsViewHeading } from './TabsViewHeading'
import styles from './Collections.module.css'

type Save = (path: string, body?: unknown, method?: string) => Promise<any>
type Item = { kind: 'folder' | 'page'; id: string }
type CollectionPage = Tab & { position: number; open_now: boolean }
type Entry = Item & {
  title: string
  subtitle: string
  position: number
  url?: string
  open?: boolean
}
function key(item: Item) {
  return item.kind + ':' + item.id
}
function pathFor(topics: Topic[], id: string | null) {
  const byId = new Map(topics.map((t) => [String(t.id), t]))
  const path: Topic[] = []
  const seen = new Set<string>()
  while (id && !seen.has(id)) {
    seen.add(id)
    const folder = byId.get(id)
    if (!folder) break
    path.unshift(folder)
    id = folder.parent_id && String(folder.parent_id)
  }
  return path
}

function useAction() {
  const pending = useRef(false)
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  async function run(work: () => Promise<void>) {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    setError('')
    try {
      await work()
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Could not save the change. Try again.',
      )
    } finally {
      pending.current = false
      setBusy(false)
    }
  }
  return { busy, error, run, clear: () => setError('') }
}

function FolderOptions({
  topics,
  options = topics,
}: {
  topics: Topic[]
  options?: Topic[]
}) {
  return (
    <>
      {options.map((t) => (
        <option key={t.id} value={String(t.id)}>
          {pathFor(topics, String(t.id))
            .map((p) => p.name)
            .join(' / ')}
        </option>
      ))}
    </>
  )
}

export function BrowserTabCollections({
  topics,
  machine,
  revision,
  catalogVersion,
  request,
  save,
  selected,
  onSelect,
  library,
  onMakeSession,
}: {
  topics: Topic[]
  machine: string
  revision: number
  catalogVersion?: string
  request: (path: string, body?: unknown, signal?: AbortSignal) => Promise<any>
  save: Save
  selected?: string
  onSelect?: (id: string) => void
  library: Tab[]
  onMakeSession: (ids: string[], name?: string) => void
}) {
  const [localSelection, setLocalSelection] = useState('')
  const selection = selected ?? localSelection
  const roots = topics.filter((t) => !t.parent_id)
  const folder = topics.find((t) => String(t.id) === selection) || roots[0]
  const id = folder ? String(folder.id) : ''
  const select = (value: string) => {
    setLocalSelection(value)
    onSelect?.(value)
  }
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [payload, setPayload] = useState<{
    id: string
    pages: CollectionPage[]
  } | null>(null)
  const [loadError, setLoadError] = useState(''),
    [version, refresh] = useState(0)
  const [menu, setMenu] = useState(''),
    [target, setTarget] = useState(''),
    [name, setName] = useState('')
  const [query, setQuery] = useState(''),
    [checked, setChecked] = useState<Set<string>>(new Set())
  const [dialog, setDialog] = useState<{
    kind: 'create' | 'rename' | 'delete' | 'add' | 'move' | 'remove'
    item?: Entry
    parent?: string | null
  } | null>(null)
  const action = useAction()
  const drag = useRef<{ item: Item; source: string | null } | null>(null)
  const [drop, setDrop] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    if (!id) return
    setLoadError('')
    request(
      '/collections/' +
        encodeURIComponent(id) +
        '/pages?' +
        new URLSearchParams({ machine }),
      undefined,
      controller.signal,
    )
      .then((data) => {
        if (!controller.signal.aborted) setPayload({ id, pages: data.pages })
      })
      .catch((err) => {
        if (!controller.signal.aborted) setLoadError(err.message)
      })
    return () => controller.abort()
  }, [id, machine, revision, catalogVersion, version])
  useEffect(() => {
    setMenu('')
  }, [id])
  const pages = payload?.id === id ? payload.pages : null
  const children = topics.filter((t) => String(t.parent_id) === id)
  const entries: Entry[] = [
    ...children.map((t) => ({
      kind: 'folder' as const,
      id: String(t.id),
      title: t.name,
      position: t.position,
      subtitle: `${t.page_count} ${t.page_count === 1 ? 'page' : 'pages'}`,
    })),
    ...(pages || []).map((p) => ({
      kind: 'page' as const,
      id: String(p.page_id),
      title: p.title || p.url,
      subtitle: p.host || p.url,
      position: p.position,
      open: p.open_now,
      url: p.url,
    })),
  ].sort(
    (a, b) =>
      a.position - b.position ||
      a.kind.localeCompare(b.kind) ||
      a.id.localeCompare(b.id, undefined, { numeric: true }),
  )
  const directIds = new Set((pages || []).map((p) => String(p.page_id)))
  const candidates = library.filter(
    (p) =>
      !directIds.has(String(p.page_id)) &&
      [p.title, p.url].some((s) =>
        s.toLowerCase().includes(query.trim().toLowerCase()),
      ),
  )
  const path = pathFor(topics, id)
  function show(next: NonNullable<typeof dialog>) {
    action.clear()
    setMenu('')
    setName(next.kind === 'rename' ? next.item!.title : '')
    setTarget('')
    setChecked(new Set())
    setQuery('')
    setDialog(next)
  }
  async function persist(path: string, body?: unknown, method?: string) {
    await save(path, body, method)
    refresh((n) => n + 1)
  }
  function move(
    item: Item,
    source: string | null,
    destination: string | null,
    before: Item | null = null,
  ) {
    return persist('/collections/move', {
      item: { id: item.id, kind: item.kind },
      source,
      destination,
      before: before && { id: before.id, kind: before.kind },
    })
  }
  const workspace = useRef<HTMLDivElement>(null)
  const requestedFocus = useRef<{
    item: string
    neighbor: string
    down: boolean
  } | null>(null)
  // The server may return tree and page updates in different renders. Restore focus
  // after the keyed DOM move, once the new relative order is actually on screen.
  useLayoutEffect(() => {
    const pending = requestedFocus.current
    if (!pending) return
    const item = workspace.current?.querySelector<HTMLElement>(
      `[data-order-key="${pending.item}"]`,
    )
    const neighbor = workspace.current?.querySelector<HTMLElement>(
      `[data-order-key="${pending.neighbor}"]`,
    )
    if (!item || !neighbor) return
    const follows = !!(
      neighbor.compareDocumentPosition(item) & Node.DOCUMENT_POSITION_FOLLOWING
    )
    if (follows !== pending.down) return
    requestedFocus.current = null
    if (
      document.activeElement === document.body ||
      document.activeElement === item
    )
      item.focus({ preventScroll: true })
  })
  function reorder(
    e: KeyboardEvent,
    list: Item[],
    index: number,
    parent: string | null,
    area: 'tree' | 'contents',
  ) {
    if (
      e.target !== e.currentTarget ||
      !e.altKey ||
      !['ArrowDown', 'ArrowUp'].includes(e.key)
    )
      return
    e.preventDefault()
    const offset = e.key === 'ArrowDown' ? 1 : -1
    if (!list[index + offset]) return
    void action.run(async () => {
      requestedFocus.current = {
        item: area + ':' + key(list[index]),
        neighbor: area + ':' + key(list[index + offset]),
        down: offset > 0,
      }
      try {
        await move(
          list[index],
          parent,
          parent,
          offset > 0 ? list[index + 2] || null : list[index - 1],
        )
      } catch (error) {
        requestedFocus.current = null
        throw error
      }
    })
  }
  function drops(
    destination: string | null,
    before: Item | null,
    marker: string,
  ) {
    return {
      'data-drop': drop === marker || undefined,
      onDragOver(e: DragEvent) {
        if (!drag.current || action.busy) return
        e.preventDefault()
        e.stopPropagation()
        setDrop(marker)
      },
      onDragLeave(e: DragEvent) {
        if (
          !(e.currentTarget as HTMLElement).contains(
            e.relatedTarget as Node | null,
          )
        )
          setDrop('')
      },
      onDrop(e: DragEvent) {
        const source = drag.current
        if (!source) return
        drag.current = null
        setDrop('')
        e.preventDefault()
        e.stopPropagation()
        if (source.item.kind === 'folder' && source.item.id === destination)
          return
        void action.run(() =>
          move(source.item, source.source, destination, before),
        )
      },
    }
  }
  function tree(parent: string | null): preact.ComponentChildren {
    const siblings = topics.filter(
      (t) => (t.parent_id ? String(t.parent_id) : null) === parent,
    )
    const items: Item[] = siblings.map((t) => ({
      kind: 'folder',
      id: String(t.id),
    }))
    return (
      <ul>
        {siblings.map((t, index) => {
          const fid = String(t.id),
            kids = topics.some((n) => String(n.parent_id) === fid)
          return (
            <li key={fid}>
              <div
                class={styles.node}
                data-selected={fid === id || undefined}
                {...drops(fid, null, 'tree:' + fid)}
              >
                {kids ? (
                  <button
                    aria-label={`${collapsed.has(fid) ? 'Expand' : 'Collapse'} ${t.name}`}
                    aria-expanded={!collapsed.has(fid)}
                    onClick={() =>
                      setCollapsed((prev) => {
                        const n = new Set(prev)
                        if (n.has(fid)) n.delete(fid)
                        else n.add(fid)
                        return n
                      })
                    }
                  >
                    <ChevronRight
                      size={14}
                      class={!collapsed.has(fid) ? styles.expanded : ''}
                    />
                  </button>
                ) : (
                  <span class={styles.spacer} />
                )}
                <button
                  class={styles.folderButton}
                  type="button"
                  data-order-key={'tree:folder:' + fid}
                  aria-pressed={id === fid}
                  aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
                  title="Option/Alt + ↑ or ↓ to reorder folders"
                  onKeyDown={(e) => reorder(e, items, index, parent, 'tree')}
                  draggable
                  onDragStart={(e) => {
                    drag.current = {
                      item: { kind: 'folder', id: fid },
                      source: parent,
                    }
                    e.dataTransfer?.setData('application/khef-collection', fid)
                  }}
                  onDragEnd={() => {
                    drag.current = null
                    setDrop('')
                  }}
                  onClick={() => select(fid)}
                >
                  {fid === id ? <FolderOpen size={16} /> : <Folder size={16} />}
                  <span>{t.name}</span>
                  <small>{t.page_count}</small>
                </button>
              </div>
              {kids && !collapsed.has(fid) && tree(fid)}
            </li>
          )
        })}
      </ul>
    )
  }
  const movingFolder = dialog?.kind === 'move' && dialog.item?.kind === 'folder'
  const destinations = topics.filter(
    (t) =>
      String(t.id) !== dialog?.parent &&
      (!movingFolder ||
        !pathFor(topics, String(t.id)).some(
          (p) => String(p.id) === dialog!.item!.id,
        )),
  )
  const current: Entry | undefined = folder && {
    kind: 'folder',
    id,
    title: folder.name,
    subtitle: '',
    position: folder.position,
  }
  function actions(entry: Entry, source: string | null) {
    return (
      <div class={styles.menu}>
        {entry.kind === 'folder' && (
          <button onClick={() => show({ kind: 'rename', item: entry })}>
            Rename
          </button>
        )}
        <button
          onClick={() => show({ kind: 'move', item: entry, parent: source })}
        >
          Move to…
        </button>
        {entry.kind === 'page' && (
          <button
            onClick={() => {
              setMenu('')
              void action.run(() => navigator.clipboard.writeText(entry.url!))
            }}
          >
            Copy link
          </button>
        )}
        <button
          onClick={() =>
            show({
              kind: entry.kind === 'page' ? 'remove' : 'delete',
              item: entry,
              parent: source,
            })
          }
        >
          {entry.kind === 'page' ? 'Remove from folder' : 'Delete folder'}
        </button>
      </div>
    )
  }
  const missingDestination =
    dialog?.kind === 'move' &&
    target !== 'root' &&
    !destinations.some((t) => String(t.id) === target)
  const blockedDelete =
    dialog?.kind === 'delete' &&
    topics.some((t) => String(t.parent_id) === dialog.item?.id)
  async function submit() {
    if (!dialog || missingDestination || blockedDelete) return
    const item = dialog.item
    switch (dialog.kind) {
      case 'create': {
        const row = await save('/collections', {
          parent_id: dialog.parent ?? null,
          name: name.trim(),
        })
        const pathIds = pathFor(topics, dialog.parent ?? null).map((t) =>
          String(t.id),
        )
        setCollapsed(
          (prev) => new Set([...prev].filter((k) => !pathIds.includes(k))),
        )
        select(String(row.id))
        break
      }
      case 'rename':
        await persist('/collections', {
          id: item!.id,
          name: name.trim(),
          parent_id: null,
        })
        break
      case 'delete':
        await persist('/collections/' + item!.id, undefined, 'DELETE')
        if (id === item!.id) select(folder?.parent_id || '')
        break
      case 'remove':
        await persist('/collections/remove', {
          collection_id: dialog.parent,
          page_ids: [item!.id],
        })
        break
      case 'move':
        await move(
          item!,
          dialog.parent ?? null,
          target === 'root' ? null : target,
        )
        break
      case 'add':
        await persist('/collections/place', {
          collection_id: dialog.parent,
          page_ids: [...checked],
        })
        break
    }
    setDialog(null)
  }
  return (
    <div class={styles.workspace} ref={workspace}>
      <header class={styles.intro}>
        <TabsViewHeading title="Collections" description="Organize pages in folders. A page can belong to more than one collection." />
      </header>
      <nav class={styles.tree} aria-label="Collection folders">
        <div class={styles.treeHead}>
          <h2>All collections</h2>
          <button
            title="New collection"
            aria-label="New collection"
            onClick={() => show({ kind: 'create', parent: null })}
          >
            <Plus size={16} />
          </button>
        </div>
        {tree(null)}
      </nav>
      <section class={styles.contents} aria-label="Collection contents">
        <div class={styles.header}>
          <div>
            <nav aria-label="Collection path" class={styles.crumbs}>
              {path.slice(0, -1).map((p) => (
                <button key={p.id} onClick={() => select(String(p.id))}>
                  {p.name} ›
                </button>
              ))}
              {path.length < 2 && <small>All collections</small>}
            </nav>
            <h2>{folder?.name || 'Collections'}</h2>
            {folder && (
              <small>
                {children.length} {children.length === 1 ? 'folder' : 'folders'}{' '}
                · {pages?.length ?? '…'}{' '}
                {pages?.length === 1 ? 'page' : 'pages'}
              </small>
            )}
          </div>
          {folder && (
            <div class={styles.buttons}>
              <button
                disabled={!pages}
                onClick={() => show({ kind: 'add', parent: id })}
              >
                Add pages…
              </button>
              <button onClick={() => show({ kind: 'create', parent: id })}>
                New folder
              </button>
              <button
                disabled={!pages?.length}
                onClick={() =>
                  onMakeSession(
                    (pages || []).map((p) => String(p.page_id)),
                    folder.name,
                  )
                }
              >
                Make a session
              </button>
              <button
                aria-label={'More actions for collection ' + folder.name}
                aria-expanded={menu === 'current'}
                onClick={() => setMenu(menu === 'current' ? '' : 'current')}
              >
                <MoreHorizontal size={16} />
              </button>
              {menu === 'current' &&
                current &&
                actions(current, folder.parent_id)}
            </div>
          )}
        </div>
        {loadError && <p role="alert">{loadError}</p>}
        {!dialog && action.error && <p role="alert">{action.error}</p>}
        {!folder ? (
          <p>Create a collection to organize pages.</p>
        ) : (
          <>
            {entries.length > 0 && (
              <p class={styles.hint}>
                Drag to reorder or drop on a folder. Use Option/Alt + ↑ or ↓ to
                reorder with the keyboard.
              </p>
            )}
            {!pages && !loadError && <p role="status">Loading pages…</p>}
            {pages && !entries.length && <p>This folder is empty.</p>}
            <ul class={styles.rows}>
              {entries.map((entry, index) => (
                <li
                  key={key(entry)}
                  class={styles.row}
                  data-order-key={'contents:' + key(entry)}
                  tabIndex={0}
                  draggable
                  aria-label={entry.title}
                  aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
                  onKeyDown={(e) => reorder(e, entries, index, id, 'contents')}
                  onDragStart={(e) => {
                    drag.current = { item: entry, source: id }
                    e.dataTransfer?.setData(
                      'application/khef-collection-item',
                      key(entry),
                    )
                  }}
                  onDragEnd={() => {
                    drag.current = null
                    setDrop('')
                  }}
                  {...drops(id, entry, key(entry))}
                >
                  <GripVertical size={14} aria-hidden="true" />
                  {entry.kind === 'folder' ? (
                    <Folder size={17} />
                  ) : (
                    <span class={styles.monogram}>
                      {entry.subtitle[0]?.toUpperCase()}
                    </span>
                  )}
                  <div class={styles.title}>
                    {entry.kind === 'folder' ? (
                      <button
                        onClick={() => select(entry.id)}
                        {...drops(entry.id, null, 'in:' + entry.id)}
                      >
                        {entry.title}
                      </button>
                    ) : /^https?:\/\//i.test(entry.url || '') ? (
                      <a href={entry.url} target="_blank" rel="noreferrer">
                        {entry.title}
                      </a>
                    ) : (
                      <strong>{entry.title}</strong>
                    )}
                    <small title={entry.url}>{entry.subtitle}</small>
                  </div>
                  {entry.open && <small class={styles.open}>Open</small>}
                  <button
                    aria-label={'More actions for ' + entry.title}
                    aria-expanded={menu === key(entry)}
                    onClick={() =>
                      setMenu(menu === key(entry) ? '' : key(entry))
                    }
                  >
                    <MoreHorizontal size={16} />
                  </button>
                  {menu === key(entry) && actions(entry, id)}
                </li>
              ))}
            </ul>
          </>
        )}
      </section>
      {dialog && (
        <ConfirmModal
          title={
            {
              create: 'New collection',
              rename: 'Rename collection',
              move: 'Move to collection',
              delete: 'Delete collection?',
              add: 'Add pages',
              remove: 'Remove page from collection?',
            }[dialog.kind]
          }
          message={
            {
              create: dialog.parent
                ? 'Create a folder inside ' + folder?.name + '.'
                : 'Create a top-level folder.',
              rename: 'Choose a name for this folder.',
              move: 'Choose a destination for ' + dialog.item?.title + '.',
              delete:
                'Pages stay in your library. Move any child folders first.',
              add: 'Choose pages from your library.',
              remove: 'The page stays in your library and other collections.',
            }[dialog.kind]
          }
          confirmLabel={
            {
              create: 'Create',
              rename: 'Save',
              move: 'Move',
              delete: 'Delete folder',
              add: 'Add pages',
              remove: 'Remove page',
            }[dialog.kind]
          }
          confirmDisabled={
            action.busy ||
            (['create', 'rename'].includes(dialog.kind) && !name.trim()) ||
            missingDestination ||
            blockedDelete ||
            (dialog.kind === 'add' && !checked.size)
          }
          cancelDisabled={action.busy}
          initialFocus="field"
          variant={
            ['delete', 'remove'].includes(dialog.kind) ? 'danger' : 'default'
          }
          onCancel={() => setDialog(null)}
          onConfirm={() => action.run(submit)}
        >
          <div class={styles.fields}>
            {['create', 'rename'].includes(dialog.kind) && (
              <label>
                Folder name
                <input
                  maxLength={120}
                  value={name}
                  onInput={(e) => setName(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && name.trim() && !e.isComposing) {
                      e.preventDefault()
                      void action.run(submit)
                    }
                  }}
                />
              </label>
            )}
            {dialog.kind === 'move' && (
              <label>
                Destination
                <select
                  value={target}
                  onChange={(e) => setTarget(e.currentTarget.value)}
                >
                  <option value="">Choose a folder</option>
                  {movingFolder && dialog.parent && (
                    <option value="root">Top level</option>
                  )}
                  <FolderOptions topics={topics} options={destinations} />
                </select>
              </label>
            )}
            {dialog.kind === 'add' && (
              <>
                <label>
                  <Search size={16} />
                  <input
                    aria-label="Find pages to add"
                    placeholder="Find pages"
                    value={query}
                    onInput={(e) => setQuery(e.currentTarget.value)}
                  />
                </label>
                <div class={styles.candidates}>
                  {candidates.map((p) => (
                    <label key={p.page_id}>
                      <input
                        type="checkbox"
                        checked={checked.has(String(p.page_id))}
                        onChange={(e) => {
                          const next = new Set(checked)
                          if (e.currentTarget.checked)
                            next.add(String(p.page_id))
                          else next.delete(String(p.page_id))
                          setChecked(next)
                        }}
                      />
                      <span>
                        {p.title || p.url}
                        <small>{p.url}</small>
                      </span>
                    </label>
                  ))}
                  {!candidates.length && <p>No matching pages to add.</p>}
                </div>
              </>
            )}
            {action.error && <p role="alert">{action.error}</p>}
          </div>
        </ConfirmModal>
      )}
    </div>
  )
}
