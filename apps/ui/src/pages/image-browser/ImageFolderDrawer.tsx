import type { ComponentChildren } from 'preact'
import { useEffect, useMemo, useState } from 'preact/hooks'
import { ChevronDown, ChevronRight, Clock, Folder, FolderOpen, Star, X } from 'lucide-preact'
import clsx from 'clsx'
import { listImageBrowserFolders, type ImageFolder } from '../../lib/api'
import styles from './ImageFolderDrawer.module.css'

type Tab = 'browse' | 'favorites' | 'recent'

interface Props {
  open: boolean
  root: string
  current: string
  favorites: string[]
  recents: string[]
  onClose: () => void
  onSelect: (path: string) => void
  onOpenOther: () => void
}

function basename(path: string) { return path.split('/').filter(Boolean).pop() || path }

export function ImageFolderDrawer({ open, root, current, favorites, recents, onClose, onSelect, onOpenOther }: Props) {
  const [tab, setTab] = useState<Tab>('browse')
  const [search, setSearch] = useState('')
  const [folders, setFolders] = useState<ImageFolder[]>([])
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [truncated, setTruncated] = useState(false)

  useEffect(() => {
    if (!open || !root) return
    let cancelled = false
    setLoading(true)
    setError(null)
    setFolders([])
    setSearch('')
    listImageBrowserFolders(root).then((result) => {
      if (cancelled) return
      setFolders(result.folders)
      setTruncated(result.truncated)
      setExpanded((prev) => new Set([...prev, root]))
    }).catch((err) => {
      if (!cancelled) setError(err instanceof Error ? err.message : 'Could not load folders')
    }).finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [open, root])

  useEffect(() => {
    if (!open || !current) return
    setExpanded((prev) => {
      const next = new Set(prev)
      let p = current
      while (p && (root === '/' || p === root || p.startsWith(`${root}/`))) {
        next.add(p)
        const parent = p.slice(0, p.lastIndexOf('/')) || '/'
        if (parent === p) break
        p = parent
      }
      return next
    })
  }, [open, current, root])

  const byParent = useMemo(() => {
    const map = new Map<string | null, ImageFolder[]>()
    for (const folder of folders) map.set(folder.parent, [...(map.get(folder.parent) ?? []), folder])
    return map
  }, [folders])
  const byPath = useMemo(() => new Map(folders.map((folder) => [folder.path, folder])), [folders])
  const matches = useMemo(() => {
    if (!search.trim()) return null
    const q = search.trim().toLowerCase()
    const visible = new Set<string>()
    for (const folder of folders) {
      if (!folder.name.toLowerCase().includes(q)) continue
      let p: string | null = folder.path
      while (p && !visible.has(p)) {
        visible.add(p)
        p = byPath.get(p)?.parent ?? null
      }
    }
    return visible
  }, [folders, byPath, search])

  if (!open) return null

  function renderBranch(folder: ImageFolder, depth: number): ComponentChildren {
    if (matches && !matches.has(folder.path)) return null
    const children = byParent.get(folder.path) ?? []
    const isExpanded = matches ? true : expanded.has(folder.path)
    return (
      <div key={folder.path}>
        <div class={clsx(styles.treeRow, current === folder.path && styles.selected)} style={{ paddingLeft: `${8 + depth * 17}px` }} role="treeitem" aria-selected={current === folder.path} aria-expanded={children.length ? isExpanded : undefined}>
          <button class={styles.expand} disabled={!children.length} onClick={() => setExpanded((prev) => { const next = new Set(prev); next.has(folder.path) ? next.delete(folder.path) : next.add(folder.path); return next })} aria-label={`${isExpanded ? 'Collapse' : 'Expand'} ${folder.name}`}>
            {children.length ? (isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />) : <span>·</span>}
          </button>
          <button class={styles.folderName} onClick={() => onSelect(folder.path)} title={folder.path} aria-label={`Open ${folder.path}`}>
            <Folder size={14} /><span>{folder.name}</span>
          </button>
        </div>
        {isExpanded && children.map((child) => renderBranch(child, depth + 1))}
      </div>
    )
  }

  const quickPaths = tab === 'favorites' ? favorites : recents
  return (
    <div class={styles.backdrop} onClick={(event) => { if (event.target === event.currentTarget) onClose() }} data-testid="kpic-folder-drawer">
      <aside class={styles.drawer} aria-label="Kpic folders">
        <div class={styles.heading}><h2>Folders</h2><button onClick={onClose} aria-label="Close folders"><X size={18} /></button></div>
        <button class={styles.openOther} onClick={onOpenOther}><FolderOpen size={15} /> Open another folder</button>
        <div class={styles.tabs} role="tablist" aria-label="Folder views">
          <button class={clsx(tab === 'browse' && styles.active)} role="tab" aria-selected={tab === 'browse'} onClick={() => setTab('browse')}>Browse</button>
          <button class={clsx(styles.iconTab, tab === 'favorites' && styles.active)} role="tab" aria-label="Favorite folders" title="Favorite folders" aria-selected={tab === 'favorites'} onClick={() => setTab('favorites')}><Star size={17} /></button>
          <button class={clsx(styles.iconTab, tab === 'recent' && styles.active)} role="tab" aria-label="Recent folders" title="Recent folders" aria-selected={tab === 'recent'} onClick={() => setTab('recent')}><Clock size={17} /></button>
        </div>
        {tab === 'browse' ? (
          <div class={styles.browse}>
            <input type="search" placeholder="Find a folder…" aria-label="Find a folder" value={search} onInput={(event) => setSearch(event.currentTarget.value)} />
            <div class={styles.meta}>{loading ? 'Loading folders…' : `${folders.length} folders${truncated ? ' · showing first 2,000' : ''}`}</div>
            <div class={styles.list} role="tree" aria-label="Folder tree">
              {error ? <p class={styles.empty}>{error}</p> : !root ? <p class={styles.empty}>Open a folder to browse its subfolders.</p> : matches?.size === 0 ? <p class={styles.empty}>No folders match “{search}”.</p> : folders[0] && renderBranch(folders[0], 0)}
            </div>
          </div>
        ) : (
          <div class={styles.list}>
            <div class={styles.meta}>{tab === 'favorites' ? 'Favorite folders' : 'Recent folders'}</div>
            {quickPaths.length ? quickPaths.map((path) => (
              <button key={path} class={clsx(styles.quickRow, current === path && styles.selected)} title={path} onClick={() => onSelect(path)}><Folder size={15} /><span><strong>{basename(path)}</strong><small>{path}</small></span></button>
            )) : <p class={styles.empty}>{tab === 'favorites' ? 'Star a folder to keep it here.' : 'Folders you open will appear here.'}</p>}
          </div>
        )}
      </aside>
    </div>
  )
}
