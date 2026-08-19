import { useState, useEffect, useMemo, useRef } from 'preact/hooks'
import { Search, X, Star, ChevronDown, ChevronRight, Pencil, Trash2 } from 'lucide-preact'
import {
  getSavedQueries, getRecentSavedQueries,
  favoriteSavedQuery, unfavoriteSavedQuery,
  getSavedQueryFolders, updateSavedQueryFolder, deleteSavedQueryFolder,
  type DbxConnection, type DbxSavedQuery, type DbxRecentSavedQuery,
  type DbxSavedQueryFolder,
} from '../../lib/dbx-api'
import { ConfirmModal } from '../../components/ui'
import styles from './DbxPage.module.css'

interface Props {
  sessionId: string | null
  activeConnectionId: string | null
  connections: DbxConnection[]
  onOpen: (query: DbxSavedQuery) => void
  onManageAll: () => void
  /** Right-click on a query row. Fired with the query plus the click coords. */
  onContextMenu?: (query: DbxSavedQuery, x: number, y: number) => void
  /** Bump to force a refetch (e.g. after a move-to-folder from the parent). */
  reloadKey?: number
  /** Notify the parent after a folder rename/delete performed inside the panel. */
  onFoldersChanged?: () => void
}

interface ConnectionGroup<T> {
  key: string
  label: string
  items: T[]
  active: boolean
}

const UNLINKED_KEY = '__unlinked__'

export function SavedQueriesPanel({ sessionId, activeConnectionId, connections, onOpen, onManageAll, onContextMenu, reloadKey, onFoldersChanged }: Props) {
  const [favorites, setFavorites] = useState<DbxSavedQuery[]>([])
  const [recent, setRecent] = useState<DbxRecentSavedQuery[]>([])
  const [allQueries, setAllQueries] = useState<DbxSavedQuery[]>([])
  const [folders, setFolders] = useState<DbxSavedQueryFolder[]>([])
  const [filter, setFilter] = useState('')
  const [busyId, setBusyId] = useState<string | null>(null)
  const [collapsedFolders, setCollapsedFolders] = useState<Set<string>>(new Set())
  const [renamingFolderId, setRenamingFolderId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  // Guards the Enter/Escape/blur triple-fire: whichever fires first wins, the
  // trailing blur (from the input unmounting) becomes a no-op. Without this,
  // Escape cancels the edit but the unmount blur still commits the draft.
  const renameFinishedRef = useRef(false)
  const [pendingDeleteFolder, setPendingDeleteFolder] = useState<DbxSavedQueryFolder | null>(null)

  async function reload() {
    try {
      const folderRes = await getSavedQueryFolders()
      setFolders(folderRes.folders)
    } catch {
      // Folder load failure degrades to a flat list
    }
    if (!sessionId) {
      setFavorites([]); setRecent([]); setAllQueries([])
      return
    }
    try {
      const [favRes, recentRes, allRes] = await Promise.all([
        getSavedQueries({ session_id: sessionId, favorite: true, limit: 50 }),
        getRecentSavedQueries(sessionId, 20),
        getSavedQueries({ session_id: sessionId, limit: 200 }),
      ])
      setFavorites(favRes.saved_queries)
      setRecent(recentRes.recent)
      setAllQueries(allRes.saved_queries)
    } catch {
      // Silently fail — empty state will render
    }
  }

  useEffect(() => { reload() }, [sessionId, reloadKey])

  const recentFiltered = useMemo(() => {
    const q = filter.toLowerCase().trim()
    const seen = new Set(favorites.map(f => f.id))
    return recent
      .filter(r => !seen.has(r.query_id))
      .filter(r => !q || r.name.toLowerCase().includes(q) || r.handle.toLowerCase().includes(q))
  }, [recent, favorites, filter])

  const favFiltered = useMemo(() => {
    const q = filter.toLowerCase().trim()
    return favorites.filter(f => !q || f.name.toLowerCase().includes(q) || f.handle.toLowerCase().includes(q))
  }, [favorites, filter])

  const folderById = useMemo(() => new Map(folders.map(f => [f.id, f])), [folders])

  const otherFiltered = useMemo(() => {
    const q = filter.toLowerCase().trim()
    const seenIds = new Set([
      ...favorites.map(f => f.id),
      ...recent.map(r => r.query_id),
    ])
    return allQueries
      .filter(a => !seenIds.has(a.id))
      .filter(a => {
        if (!q) return true
        if (a.name.toLowerCase().includes(q) || a.handle.toLowerCase().includes(q)) return true
        const folderName = a.folder_id ? folderById.get(a.folder_id)?.name : undefined
        return !!folderName && folderName.toLowerCase().includes(q)
      })
  }, [allQueries, favorites, recent, filter, folderById])

  async function toggleFavorite(query: DbxSavedQuery) {
    if (!sessionId) return
    setBusyId(query.id)
    try {
      if (query.is_favorite) {
        await unfavoriteSavedQuery(query.id, sessionId)
      } else {
        await favoriteSavedQuery(query.id, sessionId)
      }
      await reload()
    } finally {
      setBusyId(null)
    }
  }

  const total = favFiltered.length + recentFiltered.length + otherFiltered.length
  const connectionNameById = useMemo(() => new Map(connections.map(c => [c.id, c.name])), [connections])

  function connectionLabel(connectionId: string | null, fallback?: string | null): string {
    if (!connectionId) return 'Unlinked'
    return fallback || connectionNameById.get(connectionId) || 'Unknown connection'
  }

  function groupByConnection<T>(
    items: T[],
    getConnectionId: (item: T) => string | null,
    getFallbackName?: (item: T) => string | null | undefined,
  ): ConnectionGroup<T>[] {
    const groups = new Map<string, ConnectionGroup<T>>()
    for (const item of items) {
      const connectionId = getConnectionId(item)
      const key = connectionId || UNLINKED_KEY
      const existing = groups.get(key)
      if (existing) {
        existing.items.push(item)
        continue
      }
      groups.set(key, {
        key,
        label: connectionLabel(connectionId, getFallbackName?.(item)),
        items: [item],
        active: !!activeConnectionId && connectionId === activeConnectionId,
      })
    }
    return Array.from(groups.values()).sort((a, b) => {
      if (a.active !== b.active) return a.active ? -1 : 1
      if (a.key === UNLINKED_KEY) return 1
      if (b.key === UNLINKED_KEY) return -1
      return a.label.localeCompare(b.label)
    })
  }

  function renderGroupLabel<T>(group: ConnectionGroup<T>) {
    return (
      <div class={`${styles.connectionGroupLabel} ${group.active ? styles.connectionGroupActive : ''}`}>
        <span class={styles.connectionGroupName}>{group.label}</span>
        <span class={styles.connectionGroupCount}>{group.items.length}</span>
      </div>
    )
  }

  interface FolderGroup {
    folder: DbxSavedQueryFolder | null
    items: DbxSavedQuery[]
  }

  /** Split a connection group's queries into folder subgroups. Folders sort
   *  by sort_order then name; unfoldered queries trail as folder: null.
   *  EVERY folder of the connection renders — including empty ones — so an
   *  emptied folder stays visible (and deletable) instead of ghosting in the
   *  DB and 409ing later re-creates. With an active filter, an empty folder
   *  only shows when its own name matches. */
  function groupByFolder(items: DbxSavedQuery[], connectionKey: string): FolderGroup[] {
    const byFolder = new Map<string | null, DbxSavedQuery[]>()
    for (const item of items) {
      const key = item.folder_id && folderById.has(item.folder_id) ? item.folder_id : null
      const list = byFolder.get(key)
      if (list) list.push(item)
      else byFolder.set(key, [item])
    }
    const q = filter.toLowerCase().trim()
    const connectionFolders = folders.filter(f => f.connection_id === connectionKey)
    const foldered: FolderGroup[] = []
    for (const folder of connectionFolders) {
      const list = byFolder.get(folder.id) ?? []
      if (list.length === 0 && q && !folder.name.toLowerCase().includes(q)) continue
      foldered.push({ folder, items: list })
    }
    foldered.sort((a, b) => {
      const sa = a.folder!.sort_order - b.folder!.sort_order
      if (sa !== 0) return sa
      return a.folder!.name.localeCompare(b.folder!.name)
    })
    const ungrouped = byFolder.get(null)
    if (ungrouped) foldered.push({ folder: null, items: ungrouped })
    return foldered
  }

  async function finishFolderRename(folder: DbxSavedQueryFolder, commit: boolean) {
    if (renameFinishedRef.current) return
    renameFinishedRef.current = true
    setRenamingFolderId(null)
    if (!commit) return
    const name = renameDraft.trim()
    if (!name || name === folder.name) return
    try {
      await updateSavedQueryFolder(folder.id, { name })
      await reload()
      onFoldersChanged?.()
    } catch {
      // 409 dup name etc. — silently keep the old name; the reload shows truth
      await reload()
    }
  }

  async function confirmDeleteFolder() {
    if (!pendingDeleteFolder) return
    try {
      await deleteSavedQueryFolder(pendingDeleteFolder.id)
      await reload()
      onFoldersChanged?.()
    } finally {
      setPendingDeleteFolder(null)
    }
  }

  function renderFolderHeader(folder: DbxSavedQueryFolder, count: number) {
    const collapsed = collapsedFolders.has(folder.id)
    if (renamingFolderId === folder.id) {
      return (
        <div class={styles.folderHeader}>
          <input
            class={styles.folderRenameInput}
            value={renameDraft}
            onInput={e => setRenameDraft((e.target as HTMLInputElement).value)}
            onKeyDown={e => {
              if (e.key === 'Enter') finishFolderRename(folder, true)
              if (e.key === 'Escape') { e.stopPropagation(); finishFolderRename(folder, false) }
            }}
            onBlur={() => finishFolderRename(folder, true)}
            autoFocus
          />
        </div>
      )
    }
    return (
      <div
        class={styles.folderHeader}
        data-testid={`saved-query-folder--${folder.id}`}
        onClick={() => setCollapsedFolders(prev => {
          const next = new Set(prev)
          if (next.has(folder.id)) next.delete(folder.id)
          else next.add(folder.id)
          return next
        })}
      >
        {collapsed ? <ChevronRight size={10} /> : <ChevronDown size={10} />}
        <span class={styles.folderName}>{folder.name}</span>
        <span class={styles.folderCount}>{count}</span>
        <span class={styles.folderActions}>
          <button
            class={styles.folderActionBtn}
            title="Rename folder"
            onClick={e => { e.stopPropagation(); renameFinishedRef.current = false; setRenameDraft(folder.name); setRenamingFolderId(folder.id) }}
          >
            <Pencil size={10} />
          </button>
          <button
            class={styles.folderActionBtn}
            title="Delete folder (queries move to Ungrouped)"
            onClick={e => { e.stopPropagation(); setPendingDeleteFolder(folder) }}
          >
            <Trash2 size={10} />
          </button>
        </span>
      </div>
    )
  }

  function renderSavedQueryRow(q: DbxSavedQuery, favorite: boolean) {
    return (
      <div
        key={q.id}
        data-testid={`saved-query-row--${q.handle}`}
        class={styles.scriptItem}
        onClick={() => onOpen(q)}
        onContextMenu={onContextMenu ? (e) => { e.preventDefault(); onContextMenu(q, (e as MouseEvent).clientX, (e as MouseEvent).clientY) } : undefined}
        title={q.description || q.handle}
      >
        {favorite && <Star size={11} class={styles.savedQueryStar} fill="currentColor" />}
        <span class={styles.scriptItemLabel}>{q.name}</span>
        <button
          class={styles.scriptDelete}
          onClick={e => { e.stopPropagation(); toggleFavorite(q) }}
          disabled={busyId === q.id}
          title={favorite ? 'Remove from favorites' : 'Add to favorites'}
        >
          {favorite ? <X size={11} /> : <Star size={11} />}
        </button>
      </div>
    )
  }

  return (
    <div class={styles.savedQueriesPanel}>
      <div class={styles.sidebarHeader}>
        <span class={styles.sidebarTitle}>Saved queries</span>
        <button
          class={styles.btnAdd}
          onClick={onManageAll}
          title="Browse all saved queries"
          style={{ marginLeft: 'auto' }}
        >
          Manage
        </button>
      </div>

      {(favorites.length > 0 || recent.length > 0 || allQueries.length > 0) && (
        <div class={styles.scriptFilterBar}>
          <Search size={11} />
          <input
            class={styles.scriptFilterInput}
            value={filter}
            onInput={e => setFilter((e.target as HTMLInputElement).value)}
            placeholder="Filter queries..."
            data-testid="saved-queries--filter"
          />
          {filter && (
            <button class={styles.treeFilterClear} onClick={() => setFilter('')}>
              <X size={10} />
            </button>
          )}
        </div>
      )}

      <div class={styles.savedQueriesList}>
        {favFiltered.length > 0 && (
          <>
            <div class={styles.scriptGroupLabel}>Favorites</div>
            {groupByConnection(favFiltered, q => q.connection_id).map(group => (
              <div key={`fav-${group.key}`} class={styles.connectionGroup}>
                {renderGroupLabel(group)}
                {group.items.map(q => renderSavedQueryRow(q, true))}
              </div>
            ))}
          </>
        )}

        {recentFiltered.length > 0 && (
          <>
            <div class={styles.scriptGroupLabel}>Recent</div>
            {groupByConnection(recentFiltered, r => r.connection_id, r => r.connection_name).map(group => (
              <div key={`recent-${group.key}`} class={styles.connectionGroup}>
                {renderGroupLabel(group)}
                {group.items.map(r => {
                  const full = allQueries.find(s => s.id === r.query_id)
                  return (
                    <div
                      key={r.query_id}
                      class={styles.scriptItem}
                      onClick={() => { if (full) onOpen(full) }}
                      onContextMenu={onContextMenu && full ? (e) => { e.preventDefault(); onContextMenu(full, (e as MouseEvent).clientX, (e as MouseEvent).clientY) } : undefined}
                      title={`Last run ${formatRelativeTime(r.last_run_at)}`}
                    >
                      <span class={styles.scriptItemLabel}>{r.name}</span>
                      <span class={styles.savedQueryWhen}>{formatRelativeTime(r.last_run_at)}</span>
                    </div>
                  )
                })}
              </div>
            ))}
          </>
        )}

        {otherFiltered.length > 0 && (
          <>
            <div class={styles.scriptGroupLabel}>All</div>
            {groupByConnection(otherFiltered, q => q.connection_id).map(group => {
              const folderGroups = groupByFolder(group.items, group.key)
              const hasFolders = folderGroups.some(fg => fg.folder !== null)
              return (
                <div key={`all-${group.key}`} class={styles.connectionGroup}>
                  {renderGroupLabel(group)}
                  {folderGroups.map(fg => fg.folder ? (
                    <div key={fg.folder.id} class={styles.folderGroup}>
                      {renderFolderHeader(fg.folder, fg.items.length)}
                      {!collapsedFolders.has(fg.folder.id) && fg.items.map(q => renderSavedQueryRow(q, false))}
                    </div>
                  ) : (
                    <div key="ungrouped">
                      {hasFolders && (
                        <div class={`${styles.folderHeader} ${styles.folderHeaderStatic}`}>
                          <span class={styles.folderName}>Ungrouped</span>
                          <span class={styles.folderCount}>{fg.items.length}</span>
                        </div>
                      )}
                      {fg.items.map(q => renderSavedQueryRow(q, false))}
                    </div>
                  ))}
                </div>
              )
            })}
          </>
        )}

        {total === 0 && (
          <div class={styles.scriptEmpty}>
            {favorites.length + recent.length === 0
              ? 'No saved queries yet'
              : 'No matching queries'}
          </div>
        )}
      </div>

      {pendingDeleteFolder && (
        <ConfirmModal
          title="Delete folder?"
          message={`"${pendingDeleteFolder.name}" will be removed. Its queries are kept and move back to Ungrouped.`}
          confirmLabel="Delete"
          onConfirm={confirmDeleteFolder}
          onCancel={() => setPendingDeleteFolder(null)}
        />
      )}
    </div>
  )
}

function formatRelativeTime(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime()
  const m = Math.floor(ms / 60000)
  if (m < 1) return 'now'
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h`
  const d = Math.floor(h / 24)
  if (d < 7) return `${d}d`
  return new Date(iso).toLocaleDateString()
}
