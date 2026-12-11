import { useMemo, useRef, useState } from 'preact/hooks'
import { createPortal } from 'preact/compat'
import {
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Folder,
  GripVertical,
  MoreHorizontal,
} from 'lucide-preact'
import {
  moved,
  ranked,
  readOrder,
  saveOrder,
  type CapturedOrder,
} from './captured-order'
import { counted, type Tab } from './types'
import type { CapturedPage, PageActions } from './BrowserTabPages'
import styles from './BrowserTabPages.module.css'

export type PageGrouping = 'site' | 'seen' | 'none'
const byId = (page: CapturedPage) => String(page.page_id)
const site = (page: CapturedPage) => page.host || 'Other'
const dayBuckets = ['Today', 'Yesterday', 'Last 7 days', 'Earlier', 'Unknown']
const shortDate = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
})
const dateTime = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
})

function bucket(value: string | undefined, start: Date) {
  if (!value) return dayBuckets[4]
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return dayBuckets[4]
  const localDay = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate())
  const today = Date.UTC(start.getFullYear(), start.getMonth(), start.getDate())
  const days = (today - localDay) / 86400000
  return dayBuckets[days <= 0 ? 0 : days === 1 ? 1 : days < 7 ? 2 : 3]
}

function groupBy(pages: CapturedPage[], key: (page: CapturedPage) => string) {
  const groups = new Map<string, CapturedPage[]>()
  for (const page of pages) {
    const name = key(page)
    const entries = groups.get(name)
    if (entries) entries.push(page)
    else groups.set(name, [page])
  }
  return groups
}

function moveVisible(
  all: string[],
  visible: string[],
  from: string,
  to: string,
) {
  const reordered = moved(visible, from, to)
  const shown = new Set(visible)
  let index = 0
  return all.map((id) => (shown.has(id) ? reordered[index++] : id))
}

interface Target {
  host: string
  id?: string
}
interface Props {
  controlsTarget: HTMLElement | null
  machine: string
  library: CapturedPage[]
  matches: CapturedPage[]
  grouping: PageGrouping
  selected: string[]
  onSelect: (id: string) => void
  onGo: (page: Tab) => void
  canControl: boolean
  hasFolders: boolean
  actions: PageActions
  onDragPages: (ids: string[]) => void
  onError: (message: string) => void
}

export function CapturedPageList({
  controlsTarget,
  machine,
  library,
  matches,
  grouping,
  selected,
  onSelect,
  onGo,
  canControl,
  hasFolders,
  actions,
  onDragPages,
  onError,
}: Props) {
  const [order, setOrder] = useState(() => readOrder(machine))
  const [toggled, setToggled] = useState<Record<string, boolean>>({})
  const [menu, setMenu] = useState<string | null>(null)
  const dragged = useRef<Target | null>(null)
  const [over, setOver] = useState('')
  const fullSites = useMemo(() => groupBy(library, site), [library])
  const sortedSites = useMemo(() => {
    const keys = [...fullSites.keys()].sort(
      (a, b) =>
        fullSites.get(b)!.length - fullSites.get(a)!.length ||
        a.localeCompare(b),
    )
    return ranked(keys, order.hosts, (key) => key)
  }, [fullSites, order.hosts])
  const [initialSites] = useState(() => new Set(sortedSites.slice(0, 3)))
  const today = new Date()
  const groups = groupBy(
    matches,
    grouping === 'site'
      ? site
      : grouping === 'seen'
        ? (page) => bucket(page.last_seen_at, today)
        : () => 'All pages',
  )
  const names =
    grouping === 'site'
      ? sortedSites.filter((host) => groups.has(host))
      : grouping === 'seen'
        ? dayBuckets.filter((day) => groups.has(day))
        : ['All pages']
  const selection = new Set(selected)

  function sitePages(host: string, rows: CapturedPage[]) {
    return ranked(rows, order.pages?.['host:' + host], byId)
  }

  function canMove(from: Target | null, to: Target) {
    if (grouping !== 'site' || !from) return false
    if (!to.id) return !from.id && from.host !== to.host
    return !!from.id && from.id !== to.id && from.host === to.host
  }

  function reorder(from: Target, to: Target) {
    if (!canMove(from, to)) return
    let next: CapturedOrder
    if (from.id && to.id) {
      const ids = sitePages(from.host, fullSites.get(from.host) || []).map(byId)
      const visible = sitePages(from.host, groups.get(from.host) || []).map(
        byId,
      )
      next = {
        ...order,
        pages: {
          ...order.pages,
          ['host:' + from.host]: moveVisible(ids, visible, from.id, to.id),
        },
      }
    } else {
      next = {
        ...order,
        sort: 'manual',
        hosts: moveVisible(sortedSites, names, from.host, to.host),
      }
    }
    try {
      saveOrder(machine, next)
      setOrder(next)
    } catch {
      onError('Could not save the page order in this browser.')
    }
  }

  function handlers(target: Target) {
    const token = JSON.stringify(target)
    return {
      draggable: !!target.id || grouping === 'site',
      'data-reorder-target': over === token || undefined,
      'aria-keyshortcuts':
        grouping === 'site' ? 'Alt+ArrowUp Alt+ArrowDown' : undefined,
      onDragStart(event: DragEvent) {
        if (!event.dataTransfer) return
        dragged.current = target
        event.dataTransfer.setData(
          target.id ? 'application/khef-page' : 'application/khef-host',
          target.id || target.host,
        )
        onDragPages(
          target.id ? (selection.has(target.id) ? selected : [target.id]) : [],
        )
      },
      onDragOver(event: DragEvent) {
        if (!canMove(dragged.current, target)) return
        event.preventDefault()
        setOver(token)
      },
      onDragLeave(event: DragEvent) {
        if (
          !(event.currentTarget as HTMLElement).contains(
            event.relatedTarget as Node | null,
          )
        )
          setOver('')
      },
      onDrop(event: DragEvent) {
        if (!dragged.current || !canMove(dragged.current, target)) return
        event.preventDefault()
        reorder(dragged.current, target)
        setOver('')
      },
      onDragEnd() {
        dragged.current = null
        onDragPages([])
        setOver('')
      },
      onKeyDown(event: KeyboardEvent) {
        if (
          event.target !== event.currentTarget ||
          !event.altKey ||
          event.shiftKey ||
          event.ctrlKey ||
          event.metaKey ||
          grouping !== 'site'
        )
          return
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
        event.preventDefault()
        const ids = target.id
          ? sitePages(target.host, groups.get(target.host) || []).map(byId)
          : names
        const neighbor =
          ids[
            ids.indexOf(target.id ?? target.host) +
              (event.key === 'ArrowUp' ? -1 : 1)
          ]
        if (!neighbor) return
        const focused = event.currentTarget as HTMLElement
        reorder(
          target,
          target.id ? { host: target.host, id: neighbor } : { host: neighbor },
        )
        queueMicrotask(() => {
          if (document.activeElement === document.body && focused.isConnected)
            focused.focus()
        })
      },
    }
  }

  function isOpen(name: string) {
    return (
      toggled[grouping + ':' + name] ??
      (grouping !== 'site' ||
        initialSites.has(name) ||
        matches.length < library.length)
    )
  }
  const allExpanded = names.every(isOpen)
  const groupAction = allExpanded ? 'Collapse all' : 'Expand all'

  return (
    <>
      {controlsTarget &&
        grouping !== 'none' &&
        names.length > 0 &&
        createPortal(
          <div role="group" aria-label="Page groups">
            <button
              aria-label={groupAction}
              title={groupAction}
              aria-expanded={allExpanded}
              onClick={() =>
                setToggled((current) => ({
                  ...current,
                  ...Object.fromEntries(
                    names.map((name) => [grouping + ':' + name, !allExpanded]),
                  ),
                }))
              }
            >
              {allExpanded ? (
                <ChevronsDownUp size={16} aria-hidden="true" />
              ) : (
                <ChevronsUpDown size={16} aria-hidden="true" />
              )}
            </button>
          </div>,
          controlsTarget,
        )}
      <ul class={styles.groupList}>
        {names.map((name) => {
          const rows = groups.get(name) || []
          const ordered =
            grouping === 'site'
              ? sitePages(name, rows)
              : grouping === 'seen'
                ? [...rows].sort((a, b) =>
                    (b.last_seen_at || '').localeCompare(a.last_seen_at || ''),
                  )
                : rows
          const key = grouping + ':' + name
          const open = isOpen(name)
          return (
            <li key={key}>
              <button
                class={styles.group}
                aria-expanded={open}
                onClick={() => setToggled({ ...toggled, [key]: !open })}
                {...handlers({ host: name })}
                title={
                  grouping === 'site'
                    ? 'Drag or use Option/Alt + ↑ or ↓ to reorder sites'
                    : undefined
                }
              >
                <ChevronRight
                  size={15}
                  aria-hidden="true"
                  class={open ? styles.rotated : ''}
                />
                <strong>{name}</strong>
                <small>{counted(rows.length, 'page')}</small>
              </button>
              {open && (
                <ul class={styles.rowList}>
                  {ordered.map((page) => {
                    const id = byId(page)
                    const title = page.title || page.url
                    const rowActions = (action: (ids: string[]) => void) => {
                      setMenu(null)
                      action([id])
                    }
                    return (
                      <li
                        class={styles.row}
                        key={id}
                        tabIndex={grouping === 'site' ? 0 : undefined}
                        aria-label={title}
                        data-selected={selection.has(id) || undefined}
                        {...handlers({ host: site(page), id })}
                      >
                        <input
                          type="checkbox"
                          checked={selection.has(id)}
                          aria-label={'Select ' + title}
                          onChange={() => onSelect(id)}
                        />
                        <GripVertical
                          size={15}
                          aria-hidden="true"
                          class={styles.grip}
                        />
                        <div class={styles.rowBody}>
                          {page.is_open && page.state_id && canControl ? (
                            <button
                              class={styles.titleLink}
                              onClick={() => onGo(page)}
                              title={title}
                            >
                              {title}
                            </button>
                          ) : /^https?:\/\//i.test(page.url) ? (
                            <a
                              class={styles.titleLink}
                              href={page.url}
                              target="_blank"
                              rel="noreferrer"
                              title={title}
                            >
                              {title}
                            </a>
                          ) : (
                            <strong class={styles.titleLink} title={title}>
                              {title}
                            </strong>
                          )}
                          <small class={styles.address} title={page.url}>
                            {page.url}
                          </small>
                          <div class={styles.meta}>
                            {page.is_open && (
                              <span class={styles.open}>● Open now</span>
                            )}
                            {page.seen_count != null && (
                              <span>
                                Seen {counted(page.seen_count, 'time')}
                              </span>
                            )}
                            {page.last_seen_at && (
                              <time dateTime={page.last_seen_at}>
                                Last{' '}
                                {dateTime.format(new Date(page.last_seen_at))}
                              </time>
                            )}
                            {page.first_seen_at && (
                              <time dateTime={page.first_seen_at}>
                                First{' '}
                                {shortDate.format(new Date(page.first_seen_at))}
                              </time>
                            )}
                            {page.topics?.map((t) => (
                              <span class={styles.chip} key={t.id}>
                                <Folder size={11} />
                                {t.name}
                              </span>
                            ))}
                          </div>
                        </div>
                        <div
                          class={styles.rowActions}
                          onFocusOut={(event) => {
                            if (
                              !event.currentTarget.contains(
                                event.relatedTarget as Node | null,
                              ) &&
                              menu === id
                            )
                              setMenu(null)
                          }}
                          onKeyDown={(event) => {
                            if (event.key !== 'Escape' || menu !== id) return
                            setMenu(null)
                            event.currentTarget.querySelector('button')?.focus()
                          }}
                        >
                          <button
                            aria-label={'More actions for ' + title}
                            aria-expanded={menu === id}
                            onClick={() => setMenu(menu === id ? null : id)}
                          >
                            <MoreHorizontal size={17} />
                          </button>
                          {menu === id && (
                            <div
                              role="group"
                              aria-label={'Actions for ' + title}
                              class={styles.menu}
                            >
                              <button
                                disabled={!canControl || !hasFolders}
                                onClick={() => rowActions(actions.place)}
                              >
                                Place in collection…
                              </button>
                              <button
                                disabled={!canControl}
                                onClick={() => rowActions(actions.addToSession)}
                              >
                                Add to session…
                              </button>
                              <button
                                disabled={!canControl || page.is_open}
                                title={
                                  page.is_open
                                    ? 'Close the tab before deleting this page'
                                    : undefined
                                }
                                onClick={() => rowActions(actions.remove)}
                              >
                                Delete…
                              </button>
                            </div>
                          )}
                        </div>
                      </li>
                    )
                  })}
                </ul>
              )}
            </li>
          )
        })}
      </ul>
    </>
  )
}
