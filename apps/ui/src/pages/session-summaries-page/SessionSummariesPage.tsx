import { type ComponentChildren } from 'preact'
import { useState, useEffect, useRef, useCallback } from 'preact/hooks'
import { Link } from 'wouter-preact'
import { Search, X, ChevronRight, Pencil, Copy, Check, RefreshCw, Sparkles, Trash2 } from 'lucide-preact'
import clsx from 'clsx'
import {
  getSession,
  getSessionSummary,
  getSessionSummarySnapshot,
  updateSessionSummary,
  updateSessionSummarySnapshot,
  getSessionCompactions,
  deleteSessionCompaction,
  deleteSessionSummarySnapshot,
  createKdagJob,
  runKdagJob,
  getSessionSummaryTrash,
  restoreSessionSummarySnapshot,
  permanentlyDeleteSessionSummarySnapshot,
  emptySessionSummaryTrash,
} from '../../lib/api'
import { renderMarkdown } from '../../lib/markdown'
import { ConfirmModal, LoadingMessage, useToast } from '../../components/ui'
import { CompactSummaryButton } from '../../components/session/CompactSummaryButton'
import { NotFoundPage } from '../NotFoundPage'
import type { SessionDetail, SessionSummaryResponse, SessionSummary, SessionSummarySnapshot, SessionSummaryTrashItem, SessionCompaction } from '../../types'
import styles from './SessionSummariesPage.module.css'

interface Props {
  id: string
}

// ─── helpers ────────────────────────────────────────────────────────────────

function shortDate(iso: string): string {
  try {
    return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
  } catch {
    return iso
  }
}

/**
 * Date + time label for a compaction event — the exact moment the /compact ran.
 * Includes the year because compactions in a long-running session can span
 * months (a bare "May 14" is ambiguous) and the clock time so two compactions
 * on the same day are distinguishable. Returns an em dash when the event time
 * is unknown (null event_at: pre-column row not yet re-synced, or a matched
 * message that carried no timestamp).
 */
function compactionDate(iso: string | null): string {
  if (!iso) return '—'
  try {
    return new Date(iso).toLocaleString(undefined, {
      year: 'numeric', month: 'short', day: 'numeric',
      hour: 'numeric', minute: '2-digit',
    })
  } catch {
    return iso
  }
}

function shortSessionId(sessionId?: string | null): string {
  return sessionId ? sessionId.slice(0, 8) : 'unknown'
}

// ─── Copy menu ──────────────────────────────────────────────────────────────

interface CopyMenuProps {
  id: string
  /**
   * Resolves the card's content, lazy-loading it when collapsed. Returns
   * undefined if content can't be loaded. Lets the copy button render and work
   * even before the card is expanded, so every row shows the same action set.
   */
  getContent: () => Promise<string | undefined>
}

function CopyMenu({ id, getContent }: CopyMenuProps) {
  const [copied, setCopied] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const writeClipboard = (text: string, key: string) => {
    navigator.clipboard.writeText(text).then(() => {
      setCopied(key)
      setTimeout(() => setCopied(null), 1800)
    })
  }

  // Content copies lazy-load when the row is collapsed (content not yet fetched).
  const copyContent = (key: string) => {
    setBusy(true)
    void getContent()
      .then(text => { if (text != null) writeClipboard(text, key) })
      .finally(() => setBusy(false))
  }

  const justCopied = copied !== null

  // Mirrors the memory page export control: the primary icon is a one-click
  // default copy (content), and the extra options reveal on hover (CSS) — no
  // chevron. Works on collapsed rows via the lazy getContent loader.
  return (
    <div class={styles.copyWrap}>
      <button
        type="button"
        class={styles.iconBtn}
        title={busy ? 'Copying…' : 'Copy content'}
        disabled={busy}
        onClick={(e: MouseEvent) => { e.stopPropagation(); copyContent('content') }}
        data-testid={`summary-card--copy-${id}`}
      >
        {justCopied ? <Check size={13} /> : <Copy size={13} />}
      </button>
      <div class={styles.copyMenu} onClick={(e: MouseEvent) => e.stopPropagation()}>
        <button type="button" disabled={busy} onClick={() => copyContent('content')}>
          {copied === 'content' ? '✓ Copied' : busy ? 'Loading…' : 'Copy content'}
        </button>
        <button type="button" disabled={busy} onClick={() => copyContent('markdown')}>
          {copied === 'markdown' ? '✓ Copied' : busy ? 'Loading…' : 'Copy as markdown'}
        </button>
        <button type="button" onClick={() => writeClipboard(id, 'uuid')}>
          {copied === 'uuid' ? '✓ Copied' : 'Copy UUID'}
        </button>
      </div>
    </div>
  )
}

// ─── Collapsible card ────────────────────────────────────────────────────────

interface SummaryCardProps {
  id: string
  index: number
  badge?: { label: string; variant: 'cont' | 'ctx' | 'cur' }
  metaLeft?: string
  metaRight?: string
  /** When true, render content in a <pre> monospace block (compactions) */
  dump?: boolean
  /** Content already known (compactions + current summary). undefined = lazy-fetch */
  content?: string
  /** Async loader for lazy-fetched content (historical snapshots) */
  loadContent?: () => Promise<string>
  /** Whether this card is editable (current summary only) */
  editable?: boolean
  onSave?: (newContent: string) => Promise<void>
  onDelete?: () => void
  deleteTitle?: string
  /** Start expanded */
  defaultOpen?: boolean
  /** Whether this card matches the current search query */
  visible?: boolean
  /** If forced open by search, keep it open */
  forceOpen?: boolean
  /** Optional action buttons rendered in the card header (before the chevron) */
  headerActions?: ComponentChildren
  /** Provenance: when true, this snapshot's job ran the consolidate
   * definition. The badge renders `Consolidated · earliest–latest` if the
   * snapshot's `Session coverage:` line was parsed into dates; otherwise it
   * renders bare `Consolidated`. */
  consolidated?: boolean
  coverageEarliest?: string | null
  coverageLatest?: string | null
  /** Selective consolidate: when `onSelectToggle` is set, a leading checkbox
   * column appears. `selected` mirrors the parent's selection state. */
  selected?: boolean
  onSelectToggle?: () => void
}

function SummaryCard({
  id,
  index,
  badge,
  metaLeft,
  metaRight,
  dump = false,
  content: initialContent,
  loadContent,
  editable = false,
  onSave,
  onDelete,
  deleteTitle = 'Delete',
  defaultOpen = false,
  visible = true,
  forceOpen = false,
  headerActions,
  consolidated = false,
  coverageEarliest = null,
  coverageLatest = null,
  selected = false,
  onSelectToggle,
}: SummaryCardProps) {
  const [open, setOpen] = useState(defaultOpen)
  const [content, setContent] = useState<string | undefined>(initialContent)
  const [loadingContent, setLoadingContent] = useState(false)
  const [rendered, setRendered] = useState('')
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [showDiscardConfirm, setShowDiscardConfirm] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const loadingContentPromiseRef = useRef<Promise<string | undefined> | null>(null)

  // Sync prop changes for current summary
  useEffect(() => {
    setContent(initialContent)
  }, [initialContent])

  const loadCardContent = useCallback(async () => {
    if (content !== undefined) return content
    if (!loadContent) return undefined

    if (!loadingContentPromiseRef.current) {
      setLoadingContent(true)
      loadingContentPromiseRef.current = loadContent()
        .then(c => {
          setContent(c)
          return c
        })
        .catch(() => {
          setContent('(Failed to load content)')
          return undefined
        })
        .finally(() => {
          loadingContentPromiseRef.current = null
          setLoadingContent(false)
        })
    }

    return loadingContentPromiseRef.current
  }, [content, loadContent])

  // Lazy-load content when first opened (historical snapshots)
  useEffect(() => {
    if (!open || content !== undefined || !loadContent) return
    void loadCardContent()
  }, [open, content, loadContent, loadCardContent])

  // Render markdown for prose cards
  useEffect(() => {
    if (dump || !content) { setRendered(''); return }
    let active = true
    renderMarkdown(content)
      .then(html => { if (active) setRendered(html) })
      .catch(() => { if (active) setRendered(content ?? '') })
    return () => { active = false }
  }, [content, dump])

  const effectiveOpen = open || forceOpen

  const handleToggle = () => {
    if (editing) return
    setOpen(v => !v)
  }

  const startEdit = (e: MouseEvent) => {
    e.stopPropagation()
    setOpen(true)
    void (async () => {
      const editContent = await loadCardContent()
      if (editContent === undefined) return
      setDraft(editContent)
      setEditing(true)
      setTimeout(() => textareaRef.current?.focus(), 0)
    })()
  }

  const finishCancelEdit = () => {
    setEditing(false)
    setDraft('')
  }

  const cancelEdit = (e?: MouseEvent) => {
    e?.stopPropagation()
    if (draft !== (content ?? '')) {
      setShowDiscardConfirm(true)
      return
    }
    finishCancelEdit()
  }

  const commitEdit = async (e?: MouseEvent) => {
    e?.stopPropagation()
    if (!onSave) { setEditing(false); return }
    setSaving(true)
    try {
      await onSave(draft)
      setContent(draft)
      setEditing(false)
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = (e: MouseEvent) => {
    e.stopPropagation()
    onDelete?.()
  }

  const handleTextareaKeyDown = (e: KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && (e.key === 's' || e.key === 'S')) {
      e.preventDefault()
      void commitEdit()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      cancelEdit()
    }
  }

  if (!visible) return null

  return (
    <div
      class={clsx(
        styles.card,
        effectiveOpen && styles.cardOpen,
        editing && styles.cardEditing,
        selected && styles.cardSelected,
      )}
      data-testid={`summary-card--${id}`}
    >
      {/* Header */}
      <div class={styles.cardHead} onClick={handleToggle}>
        {onSelectToggle && (
          <span
            class={styles.checkboxCol}
            onClick={(e: MouseEvent) => e.stopPropagation()}
          >
            <input
              type="checkbox"
              checked={selected}
              onChange={() => onSelectToggle()}
              data-testid={`summary-card--select-${id}`}
              aria-label="Select for consolidation"
            />
          </span>
        )}
        <span class={styles.cardIdx}>#{index}</span>
        {badge && (
          <span class={clsx(styles.badge, styles[`badge${badge.variant.charAt(0).toUpperCase()}${badge.variant.slice(1)}`])}>
            {badge.label}
          </span>
        )}
        {metaLeft && <span class={styles.cardMeta}>{metaLeft}</span>}
        {consolidated && (
          <span
            class={styles.consolidatedBadge}
            title={
              coverageEarliest && coverageLatest
                ? `Session coverage: ${coverageEarliest} – ${coverageLatest}`
                : 'Consolidated summary'
            }
            data-testid={`summary-card--consolidated-badge-${id}`}
          >
            <Sparkles size={11} />
            {coverageEarliest && coverageLatest
              ? `Consolidated · ${shortDate(coverageEarliest)}–${shortDate(coverageLatest)}`
              : 'Consolidated'}
          </span>
        )}
        <span class={styles.cardSpacer} />
        {metaRight && <span class={styles.cardMetaRight}>{metaRight}</span>}
        {editable && (
          <button
            type="button"
            class={styles.iconBtn}
            title="Edit"
            onClick={startEdit}
            data-testid={`summary-card--edit-${id}`}
          >
            <Pencil size={13} />
          </button>
        )}
        {headerActions}
        {onDelete && (
          <button
            type="button"
            class={clsx(styles.iconBtn, styles.dangerIconBtn)}
            title={deleteTitle}
            onClick={handleDelete}
            data-testid={`summary-card--delete-${id}`}
          >
            <Trash2 size={13} />
          </button>
        )}
        <CopyMenu id={id} getContent={loadCardContent} />
        <ChevronRight
          size={13}
          class={clsx(styles.cardChev, effectiveOpen && styles.cardChevOpen)}
        />
      </div>

      {/* Body */}
      {effectiveOpen && (
        <div class={styles.cardBody}>
          {editing ? (
            <div class={styles.editSurface}>
              <textarea
                ref={textareaRef}
                class={clsx(styles.editor, !dump && styles.editorProse)}
                value={draft}
                onInput={(e) => setDraft((e.target as HTMLTextAreaElement).value)}
                onKeyDown={handleTextareaKeyDown}
                spellcheck={false}
              />
              <div class={styles.editBar}>
                <span class={styles.editKbd}>Cmd+S save · Esc cancel</span>
                <button type="button" class={styles.btnCancel} onClick={cancelEdit} disabled={saving}>
                  Cancel
                </button>
                <button
                  type="button"
                  class={styles.btnSave}
                  onClick={commitEdit}
                  disabled={saving}
                >
                  {saving ? 'Saving...' : 'Save'}
                </button>
              </div>
            </div>
          ) : loadingContent ? (
            <div class={styles.scrollBox}>
              <LoadingMessage message="Loading…" />
            </div>
          ) : content === undefined ? (
            <div class={styles.scrollBox}>
              <span class={styles.muted}>No content</span>
            </div>
          ) : dump ? (
            <div class={clsx(styles.scrollBox, styles.scrollBoxDump)}>
              <pre class={styles.dumpPre}>{content}</pre>
            </div>
          ) : (
            <div class={clsx(styles.scrollBox, styles.scrollBoxProse)}>
              <div
                class={styles.prose}
                dangerouslySetInnerHTML={{ __html: rendered || content }}
              />
            </div>
          )}
        </div>
      )}
      {showDiscardConfirm && (
        <ConfirmModal
          title="Discard Changes"
          message="Discard your unsaved summary changes?"
          confirmLabel="Discard"
          variant="danger"
          onConfirm={() => {
            setShowDiscardConfirm(false)
            finishCancelEdit()
          }}
          onCancel={() => setShowDiscardConfirm(false)}
        />
      )}
    </div>
  )
}

// ─── Page ────────────────────────────────────────────────────────────────────

type TabId = 'compactions' | 'summaries' | 'deleted'
type DeleteTarget =
  | { kind: 'compaction'; id: string }
  | { kind: 'summary'; id: string; isCurrent: boolean }
  | { kind: 'trash-permanent'; id: string }
  | { kind: 'trash-empty'; count: number }

// ─── Page ────────────────────────────────────────────────────────────────────

export function SessionSummariesPage({ id }: Props) {
  const { showToast } = useToast()

  const [session, setSession] = useState<SessionDetail | null>(null)
  const [summaryData, setSummaryData] = useState<SessionSummaryResponse | null>(null)
  const [identityData, setIdentityData] = useState<SessionSummaryResponse['identity']>(null)
  const [compactions, setCompactions] = useState<SessionCompaction[]>([])
  const [trash, setTrash] = useState<SessionSummaryTrashItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const [activeTab, setActiveTab] = useState<TabId>('compactions')
  const [searchQuery, setSearchQuery] = useState('')
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null)
  const searchRef = useRef<HTMLInputElement>(null)

  // Consolidate state
  // `null` = no confirm modal open
  // 'all'  = confirming Consolidate all (sends no snapshot_ids)
  // 'selected' = confirming Consolidate selected (sends current selectedSnapshotIds)
  const [consolidateConfirm, setConsolidateConfirm] = useState<null | 'all' | 'selected'>(null)
  const [consolidateStarting, setConsolidateStarting] = useState(false)
  /** Snapshot ids the user has checked on Summary cards. Cleared when the
   * user switches tabs, fires consolidate, or hits Clear selection. */
  const [selectedSnapshotIds, setSelectedSnapshotIds] = useState<Set<string>>(new Set())

  // ── Load ──
  // The session must exist (a 404 here is a real "not found"). Summary,
  // compactions, summaries, and trash are each independent and optional —
  // a session with no summary still has compactions and Deleted panes, so
  // their absence (404 / empty) must not collapse the whole page.
  useEffect(() => {
    let active = true
    setLoading(true)
    setError(null)
    ;(async () => {
      try {
        const sessionRes = await getSession(id, false)
        if (!active) return
        setSession(sessionRes.session)
      } catch (err: any) {
        if (!active) return
        setError(err?.message || 'Session not found')
        setLoading(false)
        return
      }

      const [summaryRes, compRes, trashRes] = await Promise.all([
        getSessionSummary(id).catch(() => null),
        getSessionCompactions(id).catch(() => ({ identity: null, compactions: [] })),
        getSessionSummaryTrash(id).catch(() => ({ trash: [] })),
      ])
      if (!active) return
      setSummaryData(summaryRes)
      setIdentityData(summaryRes?.identity ?? compRes.identity ?? null)
      setCompactions(compRes.compactions)
      setTrash(trashRes.trash)
      setLoading(false)
    })()
    return () => { active = false }
  }, [id])

  // ── Refresh summaries ──
  const refreshSummaryData = useCallback(async () => {
    const summaryRes = await getSessionSummary(id).catch(() => null)
    setSummaryData(summaryRes)
  }, [id])

  // ── Refresh trash list ──
  const refreshTrash = useCallback(async () => {
    try {
      const res = await getSessionSummaryTrash(id)
      setTrash(res.trash)
    } catch {
      // silent
    }
  }, [id])

  // ── Save handlers ──
  const handleSaveSummary = useCallback(async (newContent: string) => {
    try {
      await updateSessionSummary(id, newContent)
      setSummaryData(prev => prev ? {
        ...prev,
        summary: prev.summary ? { ...prev.summary, content: newContent } : prev.summary,
      } : prev)
      showToast('Summary saved')
    } catch {
      showToast('Failed to save summary')
      throw new Error('save failed')
    }
  }, [id, showToast])

  const makeSaveSnapshot = useCallback((snapshotId: string, isCurrent: boolean) => async (newContent: string) => {
    try {
      const res = await updateSessionSummarySnapshot(id, snapshotId, newContent)
      if (isCurrent) {
        setSummaryData(prev => prev ? {
          ...prev,
          summary: prev.summary ? {
            ...prev.summary,
            content: newContent,
            updated_at: res.snapshot.updated_at ?? prev.summary.updated_at,
          } : prev.summary,
        } : prev)
      }
      showToast('Summary saved')
    } catch {
      showToast('Failed to save summary')
      throw new Error('save failed')
    }
  }, [id, showToast])

  // ── Delete handlers ──
  const handleDeleteCompaction = useCallback(async (compactionId: string) => {
    try {
      await deleteSessionCompaction(id, compactionId)
      setCompactions(prev => prev.filter(c => c.id !== compactionId))
      showToast('Compaction deleted')
    } catch {
      showToast('Failed to delete compaction')
      throw new Error('delete failed')
    }
  }, [id, showToast])

  const handleDeleteSummarySnapshot = useCallback(async (snapshotId: string) => {
    try {
      await deleteSessionSummarySnapshot(id, snapshotId)
      await refreshSummaryData()
      await refreshTrash()
      showToast('Summary moved to Deleted tab')
    } catch {
      showToast('Failed to delete summary')
      throw new Error('delete failed')
    }
  }, [id, refreshSummaryData, refreshTrash, showToast])

  // ── Restore from trash ──
  const handleRestoreTrash = useCallback(async (snapshotId: string) => {
    try {
      await restoreSessionSummarySnapshot(id, snapshotId)
      await refreshSummaryData()
      await refreshTrash()
      showToast('Snapshot restored')
    } catch {
      showToast('Failed to restore snapshot')
    }
  }, [id, refreshSummaryData, refreshTrash, showToast])

  // ── Permanent delete from trash ──
  // Permanently deleting a row clears its consolidated_into_snapshot_id link
  // server-side, which drops the count/date range on the consolidated snapshot's
  // provenance badge. Refresh both so the Summaries badge stays accurate.
  const handlePermanentDeleteTrash = useCallback(async (snapshotId: string) => {
    try {
      await permanentlyDeleteSessionSummarySnapshot(id, snapshotId)
      await Promise.all([refreshSummaryData(), refreshTrash()])
      showToast('Snapshot permanently deleted')
    } catch {
      showToast('Failed to permanently delete snapshot')
      throw new Error('permanent delete failed')
    }
  }, [id, refreshSummaryData, refreshTrash, showToast])

  // ── Empty trash (permanently delete all soft-deleted snapshots) ──
  // Refresh both summary data and trash so the panes settle. The Consolidated
  // badge itself no longer decays on trash deletion — it reads the snapshot's
  // own definition_key + parsed coverage line — but the trash list and any
  // stale counts elsewhere still need to update.
  const handleEmptyTrash = useCallback(async () => {
    try {
      const { deleted_count } = await emptySessionSummaryTrash(id)
      await Promise.all([refreshSummaryData(), refreshTrash()])
      showToast(`Permanently deleted ${deleted_count} snapshot${deleted_count === 1 ? '' : 's'}`)
    } catch {
      showToast('Failed to empty trash')
      throw new Error('empty trash failed')
    }
  }, [id, refreshSummaryData, refreshTrash, showToast])

  const handleConfirmDelete = useCallback(async () => {
    if (!deleteTarget) return
    try {
      if (deleteTarget.kind === 'compaction') {
        await handleDeleteCompaction(deleteTarget.id)
      } else if (deleteTarget.kind === 'summary') {
        await handleDeleteSummarySnapshot(deleteTarget.id)
      } else if (deleteTarget.kind === 'trash-permanent') {
        await handlePermanentDeleteTrash(deleteTarget.id)
      } else if (deleteTarget.kind === 'trash-empty') {
        await handleEmptyTrash()
      }
    } finally {
      setDeleteTarget(null)
    }
  }, [deleteTarget, handleDeleteSummarySnapshot, handleDeleteCompaction, handlePermanentDeleteTrash, handleEmptyTrash])

  // ── Consolidate: merge summary snapshots (and compactions when no
  // selection) into one. Pass `snapshotIds` to narrow the gather to a user
  // picked subset — server validates ≥2 ids, all live and same-session, and
  // excludes compactions. Fresh job each time; server soft-deletes the
  // originals on completion (recoverable from the Deleted tab).
  const handleConsolidate = useCallback(async (snapshotIds?: string[]) => {
    if (!session) return
    setConsolidateStarting(true)
    try {
      const { job } = await createKdagJob({
        job_type: 'session_summary',
        session_id: session.id,
        mode: 'consolidate',
        ...(snapshotIds && snapshotIds.length > 0 ? { snapshot_ids: snapshotIds } : {}),
      })
      await runKdagJob(job.id)
      // Clear selection so the toolbar collapses back to its "no selection"
      // shape after the user fires.
      setSelectedSnapshotIds(new Set())
      showToast('Consolidate job started')
      // Optimistic: mark the summary as having an in-flight job so the
      // toolbar button gates itself while polling catches up.
      setSummaryData(prev => prev ? {
        ...prev,
        job: {
          id: job.id,
          run_id: null,
          status: 'running',
          error: null,
          duration_ms: null,
          created_at: job.created_at,
          step_progress: null,
        },
      } : prev)
    } catch (err: any) {
      const status = err?.response?.status
      if (status === 409) {
        showToast('A summary job is already running for this session')
      } else if (status === 400) {
        let detail = ''
        try {
          const body = await err.response.json()
          detail = body?.error || ''
        } catch {}
        showToast(detail || 'Could not start consolidate job')
      } else {
        showToast(err?.message || 'Failed to start consolidate job')
      }
    } finally {
      setConsolidateStarting(false)
    }
  }, [session, showToast])

  const jobActive = summaryData?.job?.status === 'pending' || summaryData?.job?.status === 'running'

  // While a job is active, poll for completion so the Summaries list refreshes
  // (consolidate soft-deletes originals; this page is the surface that
  // shows the result). Also refresh the trash since consolidate moves the
  // originals there.
  useEffect(() => {
    if (!jobActive) return
    const interval = setInterval(() => {
      void refreshSummaryData()
      void refreshTrash()
    }, 3000)
    return () => clearInterval(interval)
  }, [jobActive, refreshSummaryData, refreshTrash])

  // Clear snapshot selection when leaving the Summaries tab so a user who
  // selects on Summaries, switches to Deleted, and comes back doesn't see
  // stale picks against a list that may have changed underneath them.
  useEffect(() => {
    if (activeTab !== 'summaries' && selectedSnapshotIds.size > 0) {
      setSelectedSnapshotIds(new Set())
    }
  }, [activeTab, selectedSnapshotIds.size])

  // ── Lazy snapshot loader ──
  const makeSnapshotLoader = useCallback((snapshotId: string) => async () => {
    const res = await getSessionSummarySnapshot(id, snapshotId)
    return res.snapshot.content
  }, [id])

  // ── Derived ──
  const nickname = session?.nickname || session?.name || id.slice(0, 8)
  const isActive = (session as any)?.is_active ?? false
  const q = searchQuery.trim().toLowerCase()

  const currentSummary: SessionSummary | null = summaryData?.summary ?? null
  const identity = summaryData?.identity ?? identityData
  const sourceLabel = (item: { source_session_id?: string | null; source_session_nickname?: string | null }) => {
    if (!identity) return null
    const label = item.source_session_nickname || shortSessionId(item.source_session_id)
    return `source ${label}`
  }
  // The server's snapshots array includes the current snapshot; exclude it here
  // since the current summary is rendered as its own card. Without this the
  // current snapshot renders twice (once as "current", once as a historical row)
  // and the count is inflated by one. The array is already newest-first (the API
  // orders by created_at DESC), so no client-side reversing is needed.
  const allSnapshots: SessionSummarySnapshot[] = summaryData?.snapshots ?? []
  const snapshots: SessionSummarySnapshot[] = currentSummary
    ? allSnapshots.filter(s => s.id !== currentSummary.id)
    : allSnapshots
  // Look up the current snapshot's provenance from the full snapshots list
  // (the SessionSummary type doesn't carry consolidated/coverage_* itself).
  const currentSnapshotRecord = currentSummary
    ? allSnapshots.find(s => s.id === currentSummary.id) ?? null
    : null

  // All summary cards: current summary first (index = snapshots.length + 1), then
  // historical snapshots newest-first (index counts down to 1 for the oldest).
  const summaryCount = (currentSummary ? 1 : 0) + snapshots.length

  // ── Selective consolidate ──
  // The ids the user can select from on Summaries (current + all historical
  // summary snapshots, in render order). Drives the header checkbox's
  // checked/indeterminate state and Select-all-N.
  const selectableSummaryIds: string[] = [
    ...(currentSummary ? [currentSummary.id] : []),
    ...snapshots.map(s => s.id),
  ]
  const selectedCount = selectedSnapshotIds.size
  const allSummariesSelected = selectableSummaryIds.length > 0 && selectedCount === selectableSummaryIds.length
  const partialSelection = selectedCount > 0 && !allSummariesSelected

  const toggleSnapshotSelection = (snapshotId: string) => {
    setSelectedSnapshotIds(prev => {
      const next = new Set(prev)
      if (next.has(snapshotId)) next.delete(snapshotId)
      else next.add(snapshotId)
      return next
    })
  }
  const selectAllSummaries = () => {
    setSelectedSnapshotIds(new Set(selectableSummaryIds))
  }
  const clearSnapshotSelection = () => {
    setSelectedSnapshotIds(new Set())
  }
  const onHeaderCheckboxChange = () => {
    if (allSummariesSelected) clearSnapshotSelection()
    else selectAllSummaries()
  }

  // Filter helpers
  const compactionVisible = (c: SessionCompaction) => {
    if (!q) return true
    return c.content.toLowerCase().includes(q) || c.kind.toLowerCase().includes(q)
  }
  const visibleCompactions = compactions.filter(compactionVisible)

  // For summaries, we can only search the current summary's content inline; historical
  // snapshots have no inline content yet (lazy), so they're shown as visible when searched
  const currentSummaryVisible = !currentSummary ? false
    : !q || currentSummary.content.toLowerCase().includes(q)

  const summaryVisibleCount = !q
    ? summaryCount
    : (currentSummaryVisible ? 1 : 0) + snapshots.length // historical always shown (can't pre-filter)

  // Trash filtering (search against inline content + reason)
  const trashItemVisible = (t: SessionSummaryTrashItem) => {
    if (!q) return true
    return t.content.toLowerCase().includes(q) || t.trashed_reason.includes(q)
  }
  const visibleTrash = trash.filter(trashItemVisible)

  const tabCounts: Record<TabId, number> = {
    compactions: compactions.length,
    summaries: summaryCount,
    deleted: trash.length,
  }

  const displayCounts: Record<TabId, number> = q
    ? { compactions: visibleCompactions.length, summaries: summaryVisibleCount, deleted: visibleTrash.length }
    : tabCounts

  const noResults: Record<TabId, boolean> = {
    compactions: q ? visibleCompactions.length === 0 : false,
    summaries: q ? summaryVisibleCount === 0 : false,
    deleted: q ? visibleTrash.length === 0 : false,
  }

  if (loading) return (
    <div class={styles.wrap}>
      <LoadingMessage stableKey={id} />
    </div>
  )

  if (error) return (
    <NotFoundPage
      code="404"
      title="Session not found"
      message={error}
      homeHref="/sessions"
      homeLabel="Back to sessions"
    />
  )

  return (
    <div class={styles.wrap} data-testid="session-summaries-page">
      {/* Breadcrumb */}
      <nav class={styles.crumbs} aria-label="Breadcrumb">
        <Link href="/" class={styles.crumbLink}>Khef</Link>
        <span class={styles.crumbSep}>/</span>
        <Link href="/sessions" class={styles.crumbLink}>Sessions</Link>
        <span class={styles.crumbSep}>/</span>
        <Link href={`/sessions/${id}`} class={styles.crumbLink}>{nickname}</Link>
        <span class={styles.crumbSep}>/</span>
        <span class={styles.crumbHere}>Summaries</span>
      </nav>

      {/* Title */}
      <div class={styles.titleRow}>
        <h1 class={styles.title}>
          <span class={clsx(styles.statusDot, isActive && styles.statusDotActive)} />
          {nickname}
        </h1>
          {session && currentSummary && ['claude-code', 'codex-cli'].includes(session.assistant.handle) && (
            <CompactSummaryButton sessionId={session.id} snapshotId={currentSummary.id} disabled={jobActive} />
          )}
      </div>
      <p class={styles.hint}>
        {identity
          ? `Compactions, summary snapshots, and deleted summaries for identity ${identity.name}.`
          : 'Compactions, summary snapshots, and the deleted-snapshot trash for this session.'}
      </p>
      {identity && (
        <div class={styles.identityBar} data-testid="session-summaries-page--identity-bar">
          <span class={styles.identityLabel}>Identity</span>
          <strong>{identity.name}</strong>
          <span>{identity.members.length} session{identity.members.length === 1 ? '' : 's'}</span>
          <span class={styles.identityMembers}>
            {identity.members.map(member => (
              <Link
                key={member.session_id}
                href={`/sessions/${member.session_id}/summaries`}
                class={clsx(styles.identityMember, member.is_current && styles.identityMemberCurrent)}
                title={member.is_current ? 'Current holder' : 'Source session'}
              >
                {member.nickname || shortSessionId(member.session_id)}
              </Link>
            ))}
          </span>
        </div>
      )}

      {/* Search */}
      <div class={clsx(styles.searchBar, q && styles.searchBarActive)}>
        <Search size={14} class={styles.searchIcon} />
        <input
          ref={searchRef}
          type="text"
          placeholder="Search summary & compaction content…"
          autocomplete="off"
          value={searchQuery}
          onInput={(e) => setSearchQuery((e.target as HTMLInputElement).value)}
          class={styles.searchInput}
          data-testid="session-summaries-page--search"
        />
        {q && (
          <button
            type="button"
            class={styles.searchClear}
            onClick={() => { setSearchQuery(''); searchRef.current?.focus() }}
            title="Clear"
          >
            <X size={13} />
          </button>
        )}
      </div>

      {/* Tab bar */}
      <div class={styles.tabs} role="tablist">
        {(['compactions', 'summaries', 'deleted'] as TabId[]).map(tab => (
          <button
            key={tab}
            type="button"
            role="tab"
            aria-selected={activeTab === tab}
            class={clsx(styles.tab, activeTab === tab && styles.tabActive)}
            onClick={() => setActiveTab(tab)}
            data-testid={`session-summaries-page--tab-${tab}`}
          >
            {tab.charAt(0).toUpperCase() + tab.slice(1)}
            <span class={clsx(styles.tabCount, activeTab === tab && styles.tabCountActive)}>
              {displayCounts[tab]}
            </span>
          </button>
        ))}
      </div>

      {/* ── Compactions pane ── */}
      {activeTab === 'compactions' && (
        <section aria-label="Compactions">
          <p class={styles.paneHint}>
            Context resets in this session — Claude /compact continuations and Codex context-compaction markers. Codex's own compaction item is encrypted; when the resumed model saves a readable account, it appears here.
          </p>
          {compactions.length === 0 && !q && (
            <div class={styles.empty}>
              <div class={styles.emptyLead}>No compactions</div>
              This session has no recorded context resets or continuations.
            </div>
          )}
          {compactions.map((c, i) => (
            <SummaryCard
              key={c.id}
              id={c.id}
              index={i + 1}
              badge={{
                label: c.kind === 'continuation' ? 'continuation' : 'context_compaction',
                variant: c.kind === 'continuation' ? 'cont' : 'ctx',
              }}
              metaLeft={[
                sourceLabel(c),
                compactionDate(c.event_at),
                c.has_model_summary ? 'Model-written account' : null,
                `chunk ${c.chunk_index}`,
              ].filter(Boolean).join(' · ')}
              dump
              content={c.content}
              editable={false}
              defaultOpen={i === 0}
              visible={!q || compactionVisible(c)}
              forceOpen={!!q && compactionVisible(c)}
              onDelete={() => setDeleteTarget({ kind: 'compaction', id: c.id })}
              deleteTitle="Delete compaction"
            />
          ))}
          {noResults.compactions && (
            <p class={styles.noResults}>No compactions match your search.</p>
          )}
        </section>
      )}

      {/* ── Summaries pane ── */}
      {activeTab === 'summaries' && (
        <section aria-label="Summaries">
          <p class={styles.paneHint}>
            The detailed summary snapshots. The current snapshot matches the Session page summary editor.
          </p>
          {/* Combined toolbar row (locked by prototype 019e7e3a):
              header checkbox + Consolidate all + inline selection context
              + Consolidate selected (N) on the right. The row reshapes as
              selection changes; the layout never moves. */}
          {summaryCount >= 1 && (
            <div class={styles.combinedRow} data-testid="summaries-pane--combined-row">
              <span
                class={styles.checkboxCol}
                onClick={(e: MouseEvent) => e.stopPropagation()}
              >
                <input
                  type="checkbox"
                  checked={allSummariesSelected}
                  // Preact mirrors React's indeterminate ref pattern: the prop
                  // doesn't reflect to the DOM, so we drive it via ref.
                  ref={(el) => {
                    if (el) el.indeterminate = partialSelection
                  }}
                  onChange={onHeaderCheckboxChange}
                  aria-label="Select all visible snapshots"
                  data-testid="summaries-pane--select-all"
                />
              </span>
              {/* Consolidate all keeps the prior "any 2 sources" gate so a
                  session with one snapshot + a compaction can still merge. */}
              <button
                type="button"
                class={clsx(styles.toolbarBtn, styles.toolbarBtnPrimary)}
                onClick={() => setConsolidateConfirm('all')}
                disabled={
                  jobActive
                  || consolidateStarting
                  || !(summaryCount + compactions.length >= 2)
                }
                title={jobActive ? 'A summary job is already running' : 'Merge all summary snapshots and compactions into one'}
                data-testid="summaries-pane--consolidate-all"
              >
                <Sparkles size={13} />
                Consolidate all
              </button>
              {selectedCount > 0 && (
                <span class={styles.selectionInfo}>
                  <span data-testid="summaries-pane--selection-count">
                    {selectedCount} selected.
                  </span>
                  {!allSummariesSelected && (
                    <button
                      type="button"
                      class={styles.selectionLink}
                      onClick={selectAllSummaries}
                      data-testid="summaries-pane--select-all-link"
                    >
                      Select all {selectableSummaryIds.length}
                    </button>
                  )}
                  <button
                    type="button"
                    class={styles.selectionLink}
                    onClick={clearSnapshotSelection}
                    data-testid="summaries-pane--clear-selection"
                  >
                    Clear selection
                  </button>
                </span>
              )}
              <span class={styles.rowSpacer} />
              {selectedCount > 0 && (
                <button
                  type="button"
                  class={styles.selectionBarBtn}
                  onClick={() => setConsolidateConfirm('selected')}
                  disabled={
                    jobActive
                    || consolidateStarting
                    || selectedCount < 2
                  }
                  title={
                    selectedCount < 2
                      ? 'Select at least 2 snapshots to consolidate'
                      : 'Merge the selected snapshots (compactions excluded)'
                  }
                  data-testid="summaries-pane--consolidate-selected"
                >
                  Consolidate selected ({selectedCount})
                </button>
              )}
            </div>
          )}
          {summaryCount === 0 && !q && (
            <div class={styles.empty}>
              <div class={styles.emptyLead}>No summaries yet</div>
              Run the Summarize job on the Session page to generate the first summary.
            </div>
          )}
          {/* Current summary — always first, editable */}
          {currentSummary && (
            <SummaryCard
              id={currentSummary.id}
              index={snapshots.length + 1}
              badge={{ label: 'current', variant: 'cur' }}
              metaLeft={[
                currentSummary.assistant_handle,
                sourceLabel(currentSummary),
              ].filter(Boolean).join(' · ')}
              metaRight={shortDate(currentSummary.updated_at)}
              dump={false}
              content={currentSummary.content}
              editable
              onSave={handleSaveSummary}
              defaultOpen
              visible={currentSummaryVisible || !q}
              forceOpen={!!q && currentSummaryVisible}
              onDelete={() => setDeleteTarget({ kind: 'summary', id: currentSummary.id, isCurrent: true })}
              deleteTitle="Delete summary"
              consolidated={currentSnapshotRecord?.consolidated ?? false}
              coverageEarliest={currentSnapshotRecord?.coverage_earliest ?? null}
              coverageLatest={currentSnapshotRecord?.coverage_latest ?? null}
              selected={selectedSnapshotIds.has(currentSummary.id)}
              onSelectToggle={() => toggleSnapshotSelection(currentSummary.id)}
            />
          )}
          {/* Historical snapshots — already newest-first from the API */}
          {snapshots.map((snap, i) => (
            <SummaryCard
              key={snap.id}
              id={snap.id}
              index={snapshots.length - i}
              metaLeft={[
                snap.assistant_handle,
                sourceLabel(snap),
              ].filter(Boolean).join(' · ')}
              metaRight={shortDate(snap.created_at)}
              dump={false}
              content={undefined}
              loadContent={makeSnapshotLoader(snap.id)}
              editable
              onSave={makeSaveSnapshot(snap.id, false)}
              defaultOpen={false}
              visible
              forceOpen={!!q}
              onDelete={() => setDeleteTarget({ kind: 'summary', id: snap.id, isCurrent: false })}
              deleteTitle="Delete summary"
              consolidated={snap.consolidated}
              coverageEarliest={snap.coverage_earliest}
              coverageLatest={snap.coverage_latest}
              selected={selectedSnapshotIds.has(snap.id)}
              onSelectToggle={() => toggleSnapshotSelection(snap.id)}
            />
          ))}
          {noResults.summaries && (
            <p class={styles.noResults}>No summaries match your search.</p>
          )}
        </section>
      )}

      {/* ── Deleted pane ── */}
      {activeTab === 'deleted' && (
        <section aria-label="Deleted summaries">
          <p class={styles.paneHint}>
            Soft-deleted summary snapshots. Restore one to return it to Summaries, or permanently delete it to remove it from the database.
          </p>
          {trash.length >= 1 && (
            <div class={styles.paneToolbar}>
              <button
                type="button"
                class={styles.toolbarBtn}
                onClick={() => setDeleteTarget({ kind: 'trash-empty', count: trash.length })}
                data-testid="deleted-pane--empty-trash"
              >
                <Trash2 size={13} />
                Empty Trash ({trash.length})
              </button>
            </div>
          )}
          {trash.length === 0 && !q && (
            <div class={styles.empty}>
              <div class={styles.emptyLead}>Trash is empty</div>
              Deleted snapshots will appear here. They can be restored to Summaries or permanently removed.
            </div>
          )}
          {visibleTrash.map((t, i) => (
            <SummaryCard
              key={t.id}
              id={t.id}
              index={visibleTrash.length - i}
              badge={{
                label: t.trashed_reason === 'consolidated' ? 'consolidated' : 'user-deleted',
                variant: t.trashed_reason === 'consolidated' ? 'cont' : 'ctx',
              }}
              metaLeft={t.assistant_handle ?? 'unknown'}
              metaRight={`deleted ${shortDate(t.trashed_at)}`}
              dump={false}
              content={t.content}
              editable={false}
              defaultOpen={false}
              visible
              forceOpen={!!q}
              onDelete={() => setDeleteTarget({ kind: 'trash-permanent', id: t.id })}
              deleteTitle="Permanently delete snapshot"
              headerActions={
                <button
                  type="button"
                  class={styles.iconBtn}
                  title="Restore to Summaries"
                  onClick={(e: MouseEvent) => {
                    e.stopPropagation()
                    void handleRestoreTrash(t.id)
                  }}
                  data-testid={`trash-card--restore-${t.id}`}
                >
                  <RefreshCw size={13} />
                </button>
              }
            />
          ))}
          {noResults.deleted && (
            <p class={styles.noResults}>No deleted snapshots match your search.</p>
          )}
        </section>
      )}

      {deleteTarget && (
        <ConfirmModal
          title={
            deleteTarget.kind === 'compaction'
              ? 'Delete Compaction'
              : deleteTarget.kind === 'trash-permanent'
                  ? 'Permanently Delete Snapshot'
                  : deleteTarget.kind === 'trash-empty'
                    ? 'Empty Trash'
                    : 'Delete Snapshot'
          }
          message={
            deleteTarget.kind === 'compaction'
              ? 'Delete this compaction record? This cannot be undone.'
              : deleteTarget.kind === 'trash-permanent'
                  ? 'Permanently delete this snapshot from the database? This cannot be undone — the snapshot will not be restorable.'
                  : deleteTarget.kind === 'trash-empty'
                    ? `Permanently delete all ${deleteTarget.count} snapshot${deleteTarget.count === 1 ? '' : 's'} from the trash? This cannot be undone.`
                    : deleteTarget.isCurrent && snapshots.length > 0
                      ? 'Delete the current summary snapshot? The next most recent snapshot will become current. The deleted snapshot moves to the Deleted tab where you can restore or permanently delete it.'
                      : deleteTarget.isCurrent
                        ? 'Delete the only summary snapshot? The snapshot moves to the Deleted tab where you can restore or permanently delete it.'
                        : 'Delete this snapshot? It moves to the Deleted tab where you can restore or permanently delete it.'
          }
          confirmLabel={
            deleteTarget.kind === 'trash-permanent' || deleteTarget.kind === 'trash-empty'
              ? 'Permanently Delete'
              : 'Delete'
          }
          variant="danger"
          onConfirm={handleConfirmDelete}
          onCancel={() => setDeleteTarget(null)}
        />
      )}

      {consolidateConfirm === 'all' && (
        <ConfirmModal
          title="Consolidate all summaries"
          message={`Merge all ${summaryCount} summary snapshot(s) plus any compaction records for this session into one consolidated summary. The originals will move to the Deleted tab where you can restore or permanently delete them. Compaction records remain in place.`}
          confirmLabel="Consolidate all"
          variant="danger"
          onConfirm={() => {
            setConsolidateConfirm(null)
            void handleConsolidate()
          }}
          onCancel={() => setConsolidateConfirm(null)}
        />
      )}
      {consolidateConfirm === 'selected' && (
        <ConfirmModal
          title="Consolidate selected snapshots"
          message={`Merge ${selectedCount} selected snapshot${selectedCount === 1 ? '' : 's'} into one consolidated summary. The originals will move to the Deleted tab where you can restore or permanently delete them. Compactions are not included when selecting specific snapshots.`}
          confirmLabel={`Consolidate ${selectedCount}`}
          variant="danger"
          onConfirm={() => {
            const ids = Array.from(selectedSnapshotIds)
            setConsolidateConfirm(null)
            void handleConsolidate(ids)
          }}
          onCancel={() => setConsolidateConfirm(null)}
        />
      )}
    </div>
  )
}
