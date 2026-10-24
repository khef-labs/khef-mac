import { useEffect, useMemo, useRef, useState, useCallback } from 'preact/hooks'
import {
  fsReveal,
  getProjects,
  getImageBrowserMetadata,
  imageBrowserFileUrl,
  imageBrowserThumbnailUrl,
  listImageBrowserImages,
  saveImageAsMemory,
  shrinkImageBrowserImage,
  type ListedImage,
  type ImageMetadata,
} from '../../lib/api'
import { fsDelete } from '../../lib/api'
import { loadStore, saveStore } from '../../lib/store'
import { LoadingMessage, useToast } from '../../components/ui'
import { FolderPicker } from '../../components/folder-picker/FolderPicker'
import { ImageFolderDrawer } from './ImageFolderDrawer'
import { Star, ChevronLeft, ChevronRight, ChevronDown, FolderOpen, Copy, Trash2, ImagePlus, FolderInput, ZoomIn, ZoomOut, Maximize, ArrowUp, Shrink, Info, MoreHorizontal, Download, Keyboard } from 'lucide-preact'
import clsx from 'clsx'
import styles from './ImageBrowserPage.module.css'
import type { Project } from '../../types'

function basename(p: string): string {
  return p.split('/').filter(Boolean).pop() || p
}

function normalizeFolderPath(p: string): string {
  const trimmed = p.trim()
  if (trimmed.length <= 1) return trimmed
  return trimmed.replace(/\/+$/, '')
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

function formatDate(iso: string): string {
  try {
    const date = new Date(iso)
    return Number.isNaN(date.getTime()) ? iso : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
  } catch {
    return iso
  }
}

type ImageSortMode = 'newest' | 'oldest' | 'name-asc' | 'name-desc' | 'size-desc' | 'size-asc'
const INITIAL_ZOOM = 0.5

const imageNameCollator = new Intl.Collator(undefined, {
  sensitivity: 'base',
  numeric: true,
})

export function sortImages(images: ListedImage[], mode: ImageSortMode): ListedImage[] {
  return [...images].sort((left, right) => {
    let result = 0
    switch (mode) {
      case 'newest':
        result = right.modified.localeCompare(left.modified)
        break
      case 'oldest':
        result = left.modified.localeCompare(right.modified)
        break
      case 'name-asc':
        result = imageNameCollator.compare(left.name, right.name)
        break
      case 'name-desc':
        result = imageNameCollator.compare(right.name, left.name)
        break
      case 'size-desc':
        result = right.size - left.size
        break
      case 'size-asc':
        result = left.size - right.size
        break
    }
    return result || imageNameCollator.compare(left.name, right.name) || left.path.localeCompare(right.path)
  })
}

export function ImageBrowserPage() {
  const initial = useMemo(() => loadStore().imageBrowser, [])
  const [loadedPath, setLoadedPath] = useState(initial.currentPath)
  const [sortMode, setSortMode] = useState<ImageSortMode>(initial.sortMode)
  const [view, setView] = useState<'grid' | 'single'>(initial.view)
  const [metaOpen, setMetaOpen] = useState(initial.metaOpen)
  const [folderFavorites, setFolderFavorites] = useState<string[]>(initial.folderFavorites)
  const [folderRecents, setFolderRecents] = useState<string[]>(initial.folderRecents)
  const [imageFavorites, setImageFavorites] = useState(new Set(initial.imageFavorites))
  const [saveProject, setSaveProject] = useState(initial.saveProject)
  const [saveProjects, setSaveProjects] = useState<Project[]>([])
  const [saveDialogOpen, setSaveDialogOpen] = useState(false)
  const [saveImage, setSaveImage] = useState<ListedImage | null>(null)
  const [saveTitle, setSaveTitle] = useState('')
  const [savedMemory, setSavedMemory] = useState<{ id: string; title: string; project: string } | null>(null)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [treeRoot, setTreeRoot] = useState(initial.currentPath)
  const [shrinkOpen, setShrinkOpen] = useState(false)
  const [shrinkMode, setShrinkMode] = useState<'optimize' | '1600' | '1200'>('optimize')
  const [shrinkDisposition, setShrinkDisposition] = useState<'copy' | 'replace'>('copy')
  const [moreOpen, setMoreOpen] = useState(false)
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const [imageVersion, setImageVersion] = useState(0)
  const [images, setImages] = useState<ListedImage[]>([])
  const [selectedIdx, setSelectedIdx] = useState(0)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [metadata, setMetadata] = useState<ImageMetadata | null>(null)
  const [busy, setBusy] = useState(false)

  const filmstripRef = useRef<HTMLDivElement | null>(null)
  const moreWrapRef = useRef<HTMLDivElement | null>(null)
  const { showToast } = useToast()

  // --- zoom & pan (single view, transient — resets per image) ---
  const ZOOM_MIN = 0.25
  const ZOOM_MAX = 8
  const ZOOM_STEP = 1.15
  const [zoom, setZoom] = useState(INITIAL_ZOOM)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const [panning, setPanning] = useState(false)
  const canvasRef = useRef<HTMLDivElement | null>(null)
  const panStart = useRef({ x: 0, y: 0, px: 0, py: 0 })

  const current: ListedImage | null = images[selectedIdx] ?? null

  const clampZoom = useCallback((z: number) => Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, z)), [])

  const resetZoom = useCallback(() => {
    setZoom(1)
    setPan({ x: 0, y: 0 })
  }, [])

  // New images start smaller; Fit and the 0 shortcut still show the full fitted size.
  useEffect(() => {
    setZoom(INITIAL_ZOOM)
    setPan({ x: 0, y: 0 })
  }, [current?.path, view])

  // Zoom toward a focal point (canvas-relative px). Keeps the point under
  // the cursor anchored as the scale changes.
  const zoomAt = useCallback((nextZoomRaw: number, focalX?: number, focalY?: number) => {
    setZoom((prevZoom) => {
      const nextZoom = clampZoom(nextZoomRaw)
      if (nextZoom === prevZoom) return prevZoom
      const rect = canvasRef.current?.getBoundingClientRect()
      if (rect && focalX != null && focalY != null) {
        // Point relative to canvas center, where the transform origin sits.
        const cx = focalX - rect.width / 2
        const cy = focalY - rect.height / 2
        setPan((prevPan) => {
          const ratio = nextZoom / prevZoom
          return { x: cx - (cx - prevPan.x) * ratio, y: cy - (cy - prevPan.y) * ratio }
        })
      } else if (nextZoom === 1) {
        setPan({ x: 0, y: 0 })
      }
      return nextZoom
    })
  }, [clampZoom])

  const zoomIn = useCallback(() => zoomAt(zoom * ZOOM_STEP), [zoom, zoomAt])
  const zoomOut = useCallback(() => zoomAt(zoom / ZOOM_STEP), [zoom, zoomAt])

  function handleWheel(e: WheelEvent) {
    if (!current) return
    e.preventDefault()
    const rect = canvasRef.current?.getBoundingClientRect()
    const fx = rect ? e.clientX - rect.left : undefined
    const fy = rect ? e.clientY - rect.top : undefined
    // Scale the zoom by the actual wheel magnitude so a gentle trackpad
    // scroll nudges slowly instead of jumping a full step per event.
    // Cap per-event delta so a big mouse-wheel notch can't overshoot.
    const WHEEL_SENSITIVITY = 0.0015
    const delta = Math.max(-0.25, Math.min(0.25, -e.deltaY * WHEEL_SENSITIVITY))
    zoomAt(zoom * (1 + delta), fx, fy)
  }

  function handlePanDown(e: MouseEvent) {
    if (zoom <= 1 || e.button !== 0) return
    // Don't start a pan when grabbing a control (nav arrows, zoom buttons).
    if (e.target instanceof Element && e.target.closest('button')) return
    e.preventDefault()
    setPanning(true)
    panStart.current = { x: e.clientX, y: e.clientY, px: pan.x, py: pan.y }
    function onMove(ev: MouseEvent) {
      setPan({
        x: panStart.current.px + (ev.clientX - panStart.current.x),
        y: panStart.current.py + (ev.clientY - panStart.current.y),
      })
    }
    function onUp() {
      document.removeEventListener('mousemove', onMove)
      document.removeEventListener('mouseup', onUp)
      setPanning(false)
    }
    document.addEventListener('mousemove', onMove)
    document.addEventListener('mouseup', onUp)
  }

  function handleCanvasDoubleClick(e: MouseEvent) {
    if (!current) return
    if (zoom === 1) {
      const rect = canvasRef.current?.getBoundingClientRect()
      const fx = rect ? e.clientX - rect.left : undefined
      const fy = rect ? e.clientY - rect.top : undefined
      zoomAt(2, fx, fy)
    } else {
      resetZoom()
    }
  }

  // Persist preferences whenever they change
  useEffect(() => {
    saveStore({ imageBrowser: { ...loadStore().imageBrowser, recursive: false, sortMode, view, metaOpen } })
  }, [sortMode, view, metaOpen])

  const loadDir = useCallback(async (dir: string, focusPath?: string, setAsTreeRoot = false) => {
    if (!dir.trim()) return
    setLoading(true)
    setError(null)
    try {
      const result = await listImageBrowserImages(dir, false)
      const sorted = sortImages(result.images, sortMode)
      setImages(sorted)
      setSelectedIdx(focusPath ? Math.max(0, sorted.findIndex((image) => image.path === focusPath)) : 0)
      setLoadedPath(result.root)
      if (setAsTreeRoot) setTreeRoot(result.root)
      setFolderRecents((previous) => {
        const next = [result.root, ...previous.filter((path) => path !== dir && path !== result.root)].slice(0, 10)
        saveStore({ imageBrowser: { ...loadStore().imageBrowser, folderRecents: next } })
        return next
      })
      setFolderFavorites((previous) => {
        if (dir === result.root || !previous.includes(dir)) return previous
        const next = [...new Set(previous.map((path) => path === dir ? result.root : path))]
        saveStore({ imageBrowser: { ...loadStore().imageBrowser, folderFavorites: next } })
        return next
      })
      saveStore({ imageBrowser: { ...loadStore().imageBrowser, currentPath: result.root } })
    } catch (err: any) {
      const status = err?.response?.status
      const body = await err?.response?.json?.().catch(() => null)
      setImages([])
      setError(body?.error ?? (status ? `HTTP ${status}` : (err?.message ?? 'Failed to load directory')))
    } finally {
      setLoading(false)
    }
  }, [sortMode])

  function handleSortModeChange(nextMode: ImageSortMode) {
    const selectedPath = current?.path
    setSortMode(nextMode)
    saveStore({ imageBrowser: { ...loadStore().imageBrowser, sortMode: nextMode } })
    setImages((previous) => {
      const sorted = sortImages(previous, nextMode)
      if (selectedPath) {
        const nextIndex = sorted.findIndex((image) => image.path === selectedPath)
        setSelectedIdx(nextIndex >= 0 ? nextIndex : 0)
      } else {
        setSelectedIdx(0)
      }
      return sorted
    })
  }

  // Hydrate on first mount
  useEffect(() => {
    if (initial.currentPath) loadDir(initial.currentPath, undefined, true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Fetch metadata when selection changes
  useEffect(() => {
    if (!current) { setMetadata(null); return }
    let cancelled = false
    getImageBrowserMetadata(current.path)
      .then((m) => { if (!cancelled) setMetadata(m) })
      .catch(() => { if (!cancelled) setMetadata(null) })
    return () => { cancelled = true }
  }, [current?.path])

  // Auto-scroll filmstrip to current
  useEffect(() => {
    if (view !== 'single') return
    const el = filmstripRef.current?.querySelector('.' + styles.current) as HTMLElement | null
    if (el) el.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' })
  }, [view, selectedIdx])

  // Keyboard nav
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLElement && ['INPUT', 'TEXTAREA'].includes(e.target.tagName)) return
      if (pickerOpen || drawerOpen || shrinkOpen || shortcutsOpen || saveDialogOpen) return
      if (!images.length) return
      const k = e.key.toLowerCase()
      if (e.key === 'ArrowLeft') { e.preventDefault(); setSelectedIdx((i) => (i - 1 + images.length) % images.length) }
      else if (e.key === 'ArrowRight') { e.preventDefault(); setSelectedIdx((i) => (i + 1) % images.length) }
      else if (k === 'f') toggleImageFavorite(images[selectedIdx])
      else if (k === 'm') setMetaOpen((v) => !v)
      else if (k === 'g') setView('grid')
      else if (k === 's') setView('single')
      else if (k === '?') setShortcutsOpen(true)
      else if (view === 'single' && (e.key === '+' || e.key === '=')) { e.preventDefault(); zoomIn() }
      else if (view === 'single' && (e.key === '-' || e.key === '_')) { e.preventDefault(); zoomOut() }
      else if (view === 'single' && e.key === '0') { e.preventDefault(); resetZoom() }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [images, selectedIdx, pickerOpen, drawerOpen, shrinkOpen, shortcutsOpen, saveDialogOpen, view, zoomIn, zoomOut, resetZoom])

  useEffect(() => {
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (saveDialogOpen && !busy) setSaveDialogOpen(false)
      else if (shrinkOpen && !busy) setShrinkOpen(false)
      else if (shortcutsOpen) setShortcutsOpen(false)
      else if (drawerOpen) setDrawerOpen(false)
      else if (moreOpen) setMoreOpen(false)
      else if (metaOpen) setMetaOpen(false)
    }
    window.addEventListener('keydown', onEscape)
    return () => window.removeEventListener('keydown', onEscape)
  }, [saveDialogOpen, shrinkOpen, shortcutsOpen, drawerOpen, moreOpen, metaOpen, busy])

  useEffect(() => {
    if (!moreOpen) return
    const onOutsidePointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !moreWrapRef.current?.contains(event.target)) setMoreOpen(false)
    }
    document.addEventListener('pointerdown', onOutsidePointerDown)
    return () => document.removeEventListener('pointerdown', onOutsidePointerDown)
  }, [moreOpen])

  // --- favorites (per-image) ---

  function toggleImageFavorite(img: ListedImage | null) {
    if (!img) return
    setImageFavorites((prev) => {
      const next = new Set(prev)
      if (next.has(img.path)) next.delete(img.path)
      else next.add(img.path)
      saveStore({ imageBrowser: { ...loadStore().imageBrowser, imageFavorites: Array.from(next) } })
      return next
    })
  }

  // --- folder picker glue ---

  function handleFolderSelected(path: string) {
    setPickerOpen(false)
    setDrawerOpen(false)
    loadDir(path, undefined, true)
  }

  function handleFolderFavoritesChange(next: string[]) {
    setFolderFavorites(next)
    saveStore({ imageBrowser: { ...loadStore().imageBrowser, folderFavorites: next } })
  }

  function handleFolderRecentsChange(next: string[]) {
    setFolderRecents(next)
    saveStore({ imageBrowser: { ...loadStore().imageBrowser, folderRecents: next } })
  }

  const normalizedLoaded = loadedPath ? normalizeFolderPath(loadedPath) : ''
  const currentIsFavorite = !!normalizedLoaded && folderFavorites.includes(normalizedLoaded)

  function toggleCurrentFavorite() {
    if (!normalizedLoaded) return
    const next = currentIsFavorite
      ? folderFavorites.filter((p) => p !== normalizedLoaded)
      : [normalizedLoaded, ...folderFavorites]
    handleFolderFavoritesChange(next)
  }

  function openSidebarFolder(path: string) {
    setDrawerOpen(false)
    const outsideTree = !treeRoot || (path !== treeRoot && !path.startsWith(`${treeRoot}/`))
    loadDir(path, undefined, outsideTree)
  }

  function openParentFolder() {
    if (!loadedPath || loadedPath === '/') return
    const parent = loadedPath.slice(0, loadedPath.lastIndexOf('/')) || '/'
    openSidebarFolder(parent)
  }

  function imageUrl(path: string) { return `${imageBrowserFileUrl(path)}&v=${imageVersion}` }

  async function handleShrink() {
    if (!current) return
    setBusy(true)
    try {
      const sourcePath = current.path
      const result = await shrinkImageBrowserImage(sourcePath, shrinkMode, shrinkDisposition)
      setShrinkOpen(false)
      if (shrinkDisposition === 'replace' && imageFavorites.has(sourcePath) && result.path !== sourcePath) {
        const next = new Set(imageFavorites)
        next.delete(sourcePath)
        next.add(result.path)
        setImageFavorites(next)
        saveStore({ imageBrowser: { ...loadStore().imageBrowser, imageFavorites: Array.from(next) } })
      }
      setImageVersion((value) => value + 1)
      await loadDir(loadedPath, result.path)
      showToast(`${shrinkDisposition === 'replace' ? 'Replaced' : 'Created'} ${basename(result.path)} · saved ${formatBytes(result.originalSize - result.size)}${result.trashedPath ? ' · original moved to Trash' : ''}`)
    } catch (err: any) {
      const body = await err?.response?.json?.().catch(() => null)
      const routeMissing = err?.response?.status === 404 && body?.message?.includes('Route POST:/api/image-browser/shrink not found')
      showToast(routeMissing ? 'Shrink is unavailable in the running API. Reload the API to pick up this feature.' : body?.error ?? err?.message ?? 'Could not shrink image', undefined, { variant: 'error' })
    } finally { setBusy(false) }
  }

  // --- single-image actions ---

  async function handleReveal() {
    if (!current) return
    setBusy(true)
    try {
      await fsReveal(current.path)
      showToast('Revealed in Finder')
    } catch (err: any) {
      showToast(err?.message ?? 'Failed to reveal', undefined, { variant: 'error' })
    } finally { setBusy(false) }
  }

  async function handleCopyPath() {
    if (!current) return
    try {
      await navigator.clipboard.writeText(current.path)
      showToast('Path copied')
    } catch {
      showToast('Clipboard unavailable', undefined, { variant: 'error' })
    }
  }

  function handleDownload() {
    if (!current) return
    const anchor = document.createElement('a')
    anchor.href = imageUrl(current.path)
    anchor.download = current.name
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    setMoreOpen(false)
  }

  async function handleDelete() {
    if (!current) return
    if (!confirm(`Delete ${current.name}?\n\nThis removes the file from disk.`)) return
    setBusy(true)
    try {
      await fsDelete(current.path)
      const removedIdx = selectedIdx
      setImages((prev) => prev.filter((_, i) => i !== removedIdx))
      setSelectedIdx((i) => Math.max(0, Math.min(i, images.length - 2)))
      showToast(`Deleted ${current.name}`)
    } catch (err: any) {
      showToast(err?.message ?? 'Delete failed', undefined, { variant: 'error' })
    } finally { setBusy(false) }
  }

  async function openSaveDialog() {
    if (!current) return
    setSaveImage(current)
    setSaveTitle(current.name)
    setSavedMemory(null)
    setSaveDialogOpen(true)
    try {
      const projects = await getProjects()
      setSaveProjects(projects.sort((left, right) =>
        left.name.localeCompare(right.name, undefined, { sensitivity: 'base', numeric: true })
        || left.handle.localeCompare(right.handle)
      ))
    } catch {
      setSaveProjects([])
    }
  }

  async function handleSaveAsMemory() {
    if (!saveImage || !saveTitle.trim()) return
    setBusy(true)
    try {
      const result = await saveImageAsMemory(saveImage.path, saveProject, { title: saveTitle.trim() })
      saveStore({ imageBrowser: { ...loadStore().imageBrowser, saveProject } })
      setSavedMemory({ id: result.memory.id, title: result.memory.title, project: saveProjects.find((project) => project.handle === saveProject)?.name || saveProject })
    } catch (err: any) {
      const status = err?.response?.status
      const body = await err?.response?.json?.().catch(() => null)
      showToast(body?.error ?? (status ? `HTTP ${status}` : 'Save failed'), undefined, { variant: 'error' })
    } finally { setBusy(false) }
  }

  // --- render ---

  return (
    <div class={styles.wrapper} data-testid="image-browser-page">
      <main class={styles.main}>
        <div class={styles.toolbar}>
          <span class={styles.pageTitle}>Kpic</span>
          {loadedPath && loadedPath !== '/' && <button class={styles.upBtn} onClick={openParentFolder} aria-label="Up to parent folder" title="Up to parent folder"><ArrowUp size={17} /></button>}
          <button class={styles.folderButton} onClick={() => setDrawerOpen(true)} aria-expanded={drawerOpen} data-testid="image-browser--open-folder" title={loadedPath || 'Choose folder'}>
            <FolderOpen size={18} />
            <span><strong>{loadedPath ? basename(loadedPath) : 'Choose folder'}</strong>{loadedPath && <small>{loadedPath}</small>}</span>
            <ChevronDown size={14} />
          </button>
          <button
            class={clsx(styles.starToolbarBtn, currentIsFavorite && styles.on)}
            onClick={toggleCurrentFavorite}
            disabled={!loadedPath}
            title={currentIsFavorite ? 'Unstar this folder' : 'Star this folder'}
            aria-pressed={currentIsFavorite}
            data-testid="kpic--star-toggle"
          >
            <Star size={14} fill={currentIsFavorite ? 'currentColor' : 'none'} />
          </button>
          <span class={styles.toolbarSpacer} />
          <span class={styles.imageCount} data-testid="image-browser--count">{loading ? 'Loading…' : `${images.length} image${images.length === 1 ? '' : 's'}`}</span>
          <select
            class={styles.sortSelect}
            value={sortMode}
            onChange={(event) => handleSortModeChange(event.currentTarget.value as ImageSortMode)}
            aria-label="Sort images"
            data-testid="image-browser--sort"
          >
            <option value="newest">Newest first</option>
            <option value="oldest">Oldest first</option>
            <option value="name-asc">Name A–Z</option>
            <option value="name-desc">Name Z–A</option>
            <option value="size-desc">Largest first</option>
            <option value="size-asc">Smallest first</option>
          </select>
          <div class={styles.toggleGroup}>
            <button class={clsx(view === 'grid' && styles.active)} onClick={() => setView('grid')} data-testid="image-browser--view-grid">Grid</button>
            <button class={clsx(view === 'single' && styles.active)} onClick={() => setView('single')} data-testid="image-browser--view-single">Single</button>
          </div>
        </div>

        <div class={styles.content}>
          {loading && !images.length ? (
            <LoadingMessage />
          ) : error ? (
            <div class={clsx(styles.emptyState, styles.errorState)}>{error}</div>
          ) : !loadedPath ? (
            <div class={styles.emptyState}>
              <p>Open a folder to start browsing images.</p>
              <button class={styles.openFolderCta} onClick={() => setPickerOpen(true)}>
                <FolderInput size={14} />
                Open folder…
              </button>
            </div>
          ) : !images.length ? (
            <div class={styles.emptyState}>No images in this folder.</div>
          ) : view === 'grid' ? (
            <div class={styles.grid} data-testid="image-browser--grid">
              {images.map((im, i) => (
                <div
                  key={im.path}
                  class={clsx(styles.tile, i === selectedIdx && styles.selected)}
                  onClick={() => { setSelectedIdx(i); setView('single') }}
                  data-testid={`image-browser--tile-${i}`}
                >
                  <img class={styles.thumb} src={imageUrl(im.path)} alt={im.name} loading="lazy" />
                  <div class={styles.tileCaption}>
                    <span class={styles.fn} title={im.name}>{im.name}</span>
                    <button
                      class={clsx(styles.starBtn, imageFavorites.has(im.path) && styles.on)}
                      onClick={(e) => { e.stopPropagation(); toggleImageFavorite(im) }}
                      title="Toggle favorite"
                    >★</button>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div class={styles.single} data-testid="image-browser--single">
              <div class={styles.viewerHeader} data-testid="kpic-viewer-header">
                {current && (
                  <div
                    class={styles.imageBadge}
                    aria-label={`${current.name}, ${metadata?.width && metadata?.height ? `${metadata.width} by ${metadata.height}, ` : ''}${formatBytes(current.size)}`}
                  >
                    <strong title={current.name}>{current.name}</strong>
                    <span class={styles.imageBadgeDivider} aria-hidden="true" />
                    <span class={styles.imageBadgeMeta}>
                      {metadata?.width && metadata?.height && (
                        <>
                          <span>{metadata.width} × {metadata.height}</span>
                          <span aria-hidden="true">·</span>
                        </>
                      )}
                      {formatBytes(current.size)}
                    </span>
                  </div>
                )}
                <div class={styles.viewerActions}>
                  <button onClick={() => toggleImageFavorite(current)} disabled={!current} title="Favorite image (F)" aria-label="Favorite image"><Star size={17} fill={current && imageFavorites.has(current.path) ? 'currentColor' : 'none'} /></button>
                  <button onClick={() => setMetaOpen((value) => !value)} disabled={!current} title="Image details (M)" aria-label="Image details"><Info size={17} /></button>
                </div>
              </div>
              <div
                class={clsx(styles.canvas, zoom > 1 && styles.zoomed, panning && styles.panning)}
                ref={canvasRef}
                onWheel={handleWheel}
                onMouseDown={handlePanDown}
                onDblClick={handleCanvasDoubleClick}
                data-testid="image-browser--canvas"
              >
                {images.length > 1 && (
                  <button class={clsx(styles.navArrow, styles.navPrev)} onClick={() => setSelectedIdx((i) => (i - 1 + images.length) % images.length)} title="Previous (←)">
                    <ChevronLeft size={20} />
                  </button>
                )}
                {current && (
                  <img
                    src={imageUrl(current.path)}
                    alt={current.name}
                    draggable={false}
                    style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }}
                  />
                )}
                {images.length > 1 && (
                  <button class={clsx(styles.navArrow, styles.navNext)} onClick={() => setSelectedIdx((i) => (i + 1) % images.length)} title="Next (→)">
                    <ChevronRight size={20} />
                  </button>
                )}
                {current && (
                  <div class={styles.zoomControls} data-testid="image-browser--zoom-controls">
                    <button onClick={zoomOut} disabled={zoom <= ZOOM_MIN} title="Zoom out (-)" aria-label="Zoom out">
                      <ZoomOut size={15} />
                    </button>
                    <button class={styles.zoomLevel} onClick={resetZoom} title="Reset zoom (0)" aria-label="Reset zoom">
                      {Math.round(zoom * 100)}%
                    </button>
                    <button onClick={zoomIn} disabled={zoom >= ZOOM_MAX} title="Zoom in (+)" aria-label="Zoom in">
                      <ZoomIn size={15} />
                    </button>
                    <button onClick={resetZoom} disabled={zoom === 1 && pan.x === 0 && pan.y === 0} title="Fit (0)" aria-label="Fit to screen">
                      <Maximize size={15} />
                    </button>
                  </div>
                )}
              </div>
              <div class={styles.filmstrip} ref={filmstripRef}>
                {images.map((im, i) => (
                  <button
                    key={im.path}
                    type="button"
                    class={clsx(styles.filmstripItem, i === selectedIdx && styles.current)}
                    onClick={() => setSelectedIdx(i)}
                    title={im.name}
                    aria-label={`Show ${im.name}`}
                    aria-current={i === selectedIdx ? 'true' : undefined}
                  >
                    <img
                      src={`${imageBrowserThumbnailUrl(im.path)}&v=${imageVersion}`}
                      alt=""
                      loading="lazy"
                      decoding="async"
                      onLoad={(event) => event.currentTarget.classList.add(styles.loaded)}
                    />
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        <div class={clsx(styles.metaPanel, metaOpen && styles.open)}>
          {current && (
            <>
              <div class={styles.detailsHead}><strong>Details</strong><button onClick={() => setMetaOpen(false)} aria-label="Close image details">×</button></div>
              <div class={styles.kv}><span class={styles.k}>Name</span><span class={styles.v}>{current.name}</span></div>
              <div class={styles.kv}><span class={styles.k}>Path</span><span class={styles.v}>{current.path}</span></div>
              <div class={styles.kv}><span class={styles.k}>Size</span><span class={styles.v}>{formatBytes(current.size)}</span></div>
              <div class={styles.kv}><span class={styles.k}>Dimensions</span><span class={styles.v}>{metadata?.width ?? '—'} × {metadata?.height ?? '—'}</span></div>
              <div class={styles.kv}><span class={styles.k}>Modified</span><span class={styles.v}>{formatDate(current.modified)}</span></div>
              <div class={styles.kv}><span class={styles.k}>MIME</span><span class={styles.v}>{current.mime}</span></div>
              <div class={styles.kv}><span class={styles.k}>Favorited</span><span class={styles.v}>{imageFavorites.has(current.path) ? 'yes' : 'no'}</span></div>
            </>
          )}
        </div>

        <div class={styles.actionbar} data-testid="kpic-actionbar">
          <button class={styles.saveAction} onClick={openSaveDialog} disabled={!current || busy} data-testid="image-browser--save-as-memory">
            <ImagePlus size={14} />
            Save as memory
          </button>
          <button onClick={() => { setShrinkMode('optimize'); setShrinkDisposition('copy'); setShrinkOpen(true) }} disabled={!current || busy || current.ext === '.gif' || current.ext === '.svg'} data-testid="image-browser--shrink"><Shrink size={14} />Shrink</button>
          <button onClick={handleReveal} disabled={!current || busy}>
            <FolderOpen size={14} />
            Reveal
          </button>
          <button onClick={handleCopyPath} disabled={!current || busy}>
            <Copy size={14} />
            Copy path
          </button>
          <div class={styles.spacer} />
          <span class={styles.position}>{current ? `${selectedIdx + 1} of ${images.length}` : ''}</span>
          <div class={styles.moreWrap} ref={moreWrapRef}><button onClick={() => setMoreOpen((value) => !value)} aria-expanded={moreOpen} aria-label="More image actions"><MoreHorizontal size={16} /> More</button>{moreOpen && <div class={styles.moreMenu}><button onClick={() => { setMoreOpen(false); setShortcutsOpen(true) }}><Keyboard size={14} />Keyboard shortcuts</button><button onClick={handleDownload} disabled={!current}><Download size={14} />Download image</button><button onClick={() => { setMoreOpen(false); void handleDelete() }} disabled={!current || busy} class={styles.danger}><Trash2 size={14} />Delete image…</button></div>}</div>
        </div>
      </main>

      <ImageFolderDrawer open={drawerOpen} root={treeRoot} current={loadedPath} favorites={folderFavorites} recents={folderRecents} onClose={() => setDrawerOpen(false)} onSelect={openSidebarFolder} onOpenOther={() => { setDrawerOpen(false); setPickerOpen(true) }} />

      {saveDialogOpen && saveImage && <div class={styles.modalBackdrop} onClick={(event) => { if (event.target === event.currentTarget && !busy) setSaveDialogOpen(false) }} data-testid="kpic-save-dialog">
        <div class={styles.shrinkModal} role="dialog" aria-modal="true" aria-labelledby="save-memory-title">
          {savedMemory ? <>
            <div class={styles.modalHead}><h2 id="save-memory-title">Saved as memory</h2><button onClick={() => setSaveDialogOpen(false)} aria-label="Close save confirmation">×</button></div>
            <p><strong>{savedMemory.title}</strong> was saved as a reference memory in the <strong>{savedMemory.project}</strong> project.</p>
            <div class={styles.modalActions}><button onClick={() => setSaveDialogOpen(false)}>Done</button><a class={styles.primaryLink} href={`/memories/${savedMemory.id}`}>Open memory</a></div>
          </> : <>
            <div class={styles.modalHead}><h2 id="save-memory-title">Save image as memory</h2><button onClick={() => setSaveDialogOpen(false)} disabled={busy} aria-label="Close save dialog">×</button></div>
            <p>A copy of the image will be stored with a reference memory.</p>
            <div class={styles.shrinkSource}><img src={imageUrl(saveImage.path)} alt="" /><span><strong>{saveImage.name}</strong><small>{formatBytes(saveImage.size)}</small></span></div>
            <label class={styles.fieldLabel} for="kpic-save-title">Title</label>
            <input class={styles.saveInput} id="kpic-save-title" value={saveTitle} onInput={(event) => setSaveTitle(event.currentTarget.value)} />
            <label class={styles.fieldLabel} for="kpic-save-project">Project</label>
            <select id="kpic-save-project" value={saveProject} onChange={(event) => setSaveProject(event.currentTarget.value)}>
              {!saveProjects.some((project) => project.handle === saveProject) && <option value={saveProject}>{saveProject}</option>}
              {saveProjects.map((project) => <option key={project.id} value={project.handle}>{project.name}</option>)}
            </select>
            <div class={styles.modalActions}><button onClick={() => setSaveDialogOpen(false)} disabled={busy}>Cancel</button><button class={styles.primary} onClick={handleSaveAsMemory} disabled={busy || !saveTitle.trim()}>{busy ? 'Saving…' : 'Save memory'}</button></div>
          </>}
        </div>
      </div>}

      {shrinkOpen && current && <div class={styles.modalBackdrop} onClick={(event) => { if (event.target === event.currentTarget && !busy) setShrinkOpen(false) }} data-testid="kpic-shrink-dialog">
        <div class={styles.shrinkModal} role="dialog" aria-modal="true" aria-labelledby="shrink-title">
          <div class={styles.modalHead}><h2 id="shrink-title">Shrink image</h2><button onClick={() => setShrinkOpen(false)} disabled={busy} aria-label="Close shrink dialog">×</button></div>
          <p>Make this image smaller while keeping control of the original.</p>
          <div class={styles.shrinkSource}><img src={imageUrl(current.path)} alt="" /><span><strong>{current.name}</strong><small>{metadata?.width && metadata?.height ? `${metadata.width} × ${metadata.height} · ` : ''}{formatBytes(current.size)}</small></span></div>
          <label class={styles.fieldLabel} for="kpic-shrink-mode">Output</label>
          <select id="kpic-shrink-mode" value={shrinkMode} onChange={(event) => setShrinkMode(event.currentTarget.value as typeof shrinkMode)}><option value="optimize">Optimize · keep dimensions</option><option value="1600">Resize to 1600px max edge + optimize</option><option value="1200">Resize to 1200px max edge + optimize</option></select>
          <p class={styles.shrinkNote}>{shrinkMode === 'optimize' ? 'Reduce file size without changing width or height.' : `Reduce the longest edge to ${shrinkMode}px, then optimize.`} The new image keeps a compatible format.</p>
          <fieldset class={styles.shrinkChoices}><legend>Save result</legend><label><input type="radio" name="shrink-disposition" checked={shrinkDisposition === 'copy'} onChange={() => setShrinkDisposition('copy')} /><span><strong>Keep original</strong><small>Save a smaller copy beside it.</small></span></label><label><input type="radio" name="shrink-disposition" checked={shrinkDisposition === 'replace'} onChange={() => setShrinkDisposition('replace')} /><span><strong>Replace original</strong><small>Move the original to Trash after the smaller image is ready.</small></span></label></fieldset>
          {shrinkDisposition === 'replace' && <p class={styles.trashNote}>The original moves to Trash. You can restore it from there.</p>}
          <div class={styles.modalActions}><button onClick={() => setShrinkOpen(false)} disabled={busy}>Cancel</button><button class={styles.primary} onClick={handleShrink} disabled={busy}>{busy ? 'Shrinking…' : shrinkDisposition === 'replace' ? 'Replace image' : 'Create smaller copy'}</button></div>
        </div>
      </div>}

      {shortcutsOpen && <div class={styles.modalBackdrop} onClick={(event) => { if (event.target === event.currentTarget) setShortcutsOpen(false) }}>
        <div class={styles.shrinkModal} role="dialog" aria-modal="true" aria-label="Keyboard shortcuts"><div class={styles.modalHead}><h2>Keyboard shortcuts</h2><button onClick={() => setShortcutsOpen(false)} aria-label="Close keyboard shortcuts">×</button></div><div class={styles.shortcutList}><span>Browse images</span><kbd>← →</kbd><span>Favorite image</span><kbd>F</kbd><span>Image details</span><kbd>M</kbd><span>Grid / single view</span><kbd>G / S</kbd><span>Zoom in / out / fit</span><kbd>+ / − / 0</kbd><span>Close panels</span><kbd>Esc</kbd></div></div>
      </div>}

      <FolderPicker
        visible={pickerOpen}
        onClose={() => setPickerOpen(false)}
        onSelect={handleFolderSelected}
        initialPath={loadedPath || '~/'}
        title="Open image folder"
        favorites={folderFavorites}
        onFavoritesChange={handleFolderFavoritesChange}
        recents={folderRecents}
        onRecentsChange={handleFolderRecentsChange}
        suggestedPaths={[
          { path: '~/Pictures', label: '~/Pictures', icon: 'folder' },
          { path: '~/Downloads', label: '~/Downloads', icon: 'folder' },
          { path: '~/Desktop', label: '~/Desktop', icon: 'folder' },
        ]}
      />
    </div>
  )
}
