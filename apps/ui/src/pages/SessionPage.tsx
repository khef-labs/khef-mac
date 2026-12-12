import { useState, useEffect, useMemo, useRef, useCallback } from 'preact/hooks'
import { Link, useLocation, useSearch } from 'wouter-preact'
import { Clock, FileText, User, Bot, X, ChevronLeft, ChevronRight, Sparkles, ChevronDown, ChevronUp, Loader, AlertTriangle, Pencil, Check, Copy, MessageSquareText, Code, Square, Play, Trash2, Archive, ExternalLink, Save } from 'lucide-preact'
import { InfoPopover } from '../components/ui'
import { getSession, getSessionContextBudget, getActiveSessions, terminateActiveSession, getSessionSummary, getSessionSummarySnapshot, createKdagJob, runKdagJob, retryKdagJob, getKdagJob, updateSessionSummary, exportSessionSummary, deleteSessionSummarySnapshot, deleteSessionSummary, patchSession, bulkDeleteSessions, sendLiveMessage, triggerSessionSync, syncSession, getSessionRaw, getSessionLiveMemory, planSessionSummary, createMemory, getProjects, getMemoryTypes, type SessionLiveMemory, type MemoryTypeListItem } from '../lib/api'
import { CodeEditor } from '../components/editor/CodeEditor'
import { renderMarkdown } from '../lib/markdown'
import { normalizeRawEntries, toolResultText } from '../lib/sessionRawNormalize'
import {
  getSessionNavContext,
  updateSessionNavIndex,
  getPrevSessionId,
  getNextSessionId,
  getSessionPositionInfo,
} from '../lib/sessionNavContext'
import { loadSession, saveSession } from '../lib/store'
import { getSettings } from '../lib/settings'
import { AssistantBadge, CopyButton, ConfirmModal, useToast, LoadingMessage, VirtualList } from '../components/ui'
import { useDebounce, useDocumentTitle } from '../hooks'
import { ArchiveBadge, ChatInput, SessionTerminal, SessionToolbar, ContextBudgetPanel } from '../components/session'
import { CompactSummaryButton } from '../components/session/CompactSummaryButton'
import type { ViewMode, SortOrder } from '../components/session'
import { useKdagBackends } from '../hooks/useKdagBackends'
import { CODEX_FAMILY_MODELS, ModelSelectOptions, modelDisplayName } from '../components/ui/ModelSelectOptions'
import { SessionModelLabel } from '../components/session/SessionModelLabel'
import { useLiveUpdates } from '../hooks/useLiveUpdates'
import { prepareSpeechText, useSpeechSynthesis } from '../hooks/useSpeechSynthesis'
import { useTtsHighlight } from '../hooks/useTtsHighlight'
import { mapSpeechRanges, speechStartForRange } from '../lib/speech-ranges'
import { SpeechControls } from '../components/shared/SpeechControls'
import { SpeechLanguageSelect } from '../components/shared/SpeechLanguageSelect'
import { SpeechRateSelect } from '../components/shared/SpeechRateSelect'
import { SessionContextMenu } from '../components/shared/SessionContextMenu'
import { buildTypeHierarchy, getTypeLabel } from '../lib/memoryTypes'
import { getContextUsageLevel } from '../lib/contextUsage'
import clsx from 'clsx'
import type { SessionDetail, SessionChunk, SessionSummaryResponse, KdagJobStatus, KdagJobPlan, SessionEntry, SessionContentBlock, Project, MemoryType } from '../types'
import styles from './SessionPage.module.css'

interface SessionPageProps {
  id: string
  projectId?: string
}

type SegmentRole = 'user' | 'assistant' | 'thinking' | 'tool_use' | 'tool_result'

interface ParsedSegment {
  key: string
  role: SegmentRole
  content: string
  chunkId: string
  toolName?: string
}

const TOOL_MARKER_RE = /^\[Tool: ([^\]]+)\] ?(.*)$/
const TOOL_RESULT_MARKER_RE = /^\[Tool Result: ([^\]]+)\] ?(.*)$/

// Parse chunk content into segments by role. Recognizes User:/Assistant: prefixes,
// [Thinking] blocks within assistant turns, and [Tool: <name>] markers (either on
// their own line or immediately following Assistant:).
function parseChunkContent(content: string, chunkId: string, includeTools: boolean): ParsedSegment[] {
  const segments: ParsedSegment[] = []
  const lines = content.split('\n')
  let currentRole: SegmentRole | null = null
  let currentContent: string[] = []
  let currentToolName: string | undefined
  let sourceOrdinal = 0
  const captureCurrent = () => includeTools || (currentRole !== 'tool_use' && currentRole !== 'tool_result')

  const flush = () => {
    const ordinal = currentRole ? sourceOrdinal++ : sourceOrdinal
    if (currentRole && currentContent.length > 0) {
      const seg: ParsedSegment = {
        key: `${chunkId}:${ordinal}`,
        role: currentRole,
        content: currentContent.join('\n'),
        chunkId,
      }
      if ((currentRole === 'tool_use' || currentRole === 'tool_result') && currentToolName) seg.toolName = currentToolName
      segments.push(seg)
    }
    currentContent = []
    currentToolName = undefined
  }

  for (const line of lines) {
    // Standalone tool marker line (tool_use emitted after an earlier text block)
    const toolMatch = line.match(TOOL_MARKER_RE)
    if (toolMatch) {
      flush()
      currentRole = 'tool_use'
      currentToolName = toolMatch[1]
      currentContent = includeTools ? [toolMatch[2]] : []
      continue
    }
    const toolResultMatch = line.match(TOOL_RESULT_MARKER_RE)
    if (toolResultMatch) {
      flush()
      currentRole = 'tool_result'
      currentToolName = toolResultMatch[1]
      currentContent = includeTools ? [toolResultMatch[2]] : []
      continue
    }
    if (line.startsWith('User: ')) {
      flush()
      const text = line.slice(6)
      const inlineToolResult = text.match(TOOL_RESULT_MARKER_RE)
      if (inlineToolResult) {
        currentRole = 'tool_result'
        currentToolName = inlineToolResult[1]
        currentContent = includeTools ? [inlineToolResult[2]] : []
      } else {
        const inlineTool = text.match(TOOL_MARKER_RE)
        if (inlineTool) {
          currentRole = 'tool_use'
          currentToolName = inlineTool[1]
          currentContent = includeTools ? [inlineTool[2]] : []
        } else {
          currentRole = 'user'
          currentContent = [text]
        }
      }
    } else if (line.startsWith('Assistant: ') || line.startsWith('A: ')) {
      flush()
      const prefix = line.startsWith('Assistant: ') ? 'Assistant: ' : 'A: '
      const text = line.slice(prefix.length)
      if (text.startsWith('[Thinking]')) {
        currentRole = 'thinking'
        currentContent = [text.slice(10).trim()]
      } else {
        // Assistant turn may start directly with a tool marker when there's no preceding text block
        const inlineTool = text.match(TOOL_MARKER_RE)
        if (inlineTool) {
          currentRole = 'tool_use'
          currentToolName = inlineTool[1]
          currentContent = includeTools ? [inlineTool[2]] : []
        } else {
          currentRole = 'assistant'
          currentContent = [text]
        }
      }
    } else if (currentRole && captureCurrent()) {
      // Continue current segment (handles multi-line Bash commands, wrapped text, etc.)
      currentContent.push(line)
    }
  }

  flush()
  return segments
}

interface MentionRange { start: number; end: number; token: string }

function ExactMentionText({ content, mention }: { content: string; mention: MentionRange }) {
  const target = useRef<HTMLElement>(null)
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      target.current?.scrollIntoView({ block: 'center' })
      target.current?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(frame)
  }, [mention.token])
  return <>{content.slice(0, mention.start)}<mark ref={target} tabIndex={-1} data-url-mention-target="true">
    {content.slice(mention.start, mention.end)}</mark>{content.slice(mention.end)}</>
}

function ParsedMarkdown({ content, mention }: { content: string; mention?: MentionRange }) {
  const [rendered, setRendered] = useState<{ content: string; html: string } | null>(null)
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => {
    let active = true
    renderMarkdown(content, { mentionOffset: mention?.start })
      .then(html => { if (active) setRendered({ content, html }) })
      .catch(() => { /* Keep the plain-text fallback. */ })
    return () => { active = false }
  }, [content, mention?.token])
  useEffect(() => {
    if (!mention || rendered?.content !== content) return
    const frame = requestAnimationFrame(() => {
      const target = root.current?.querySelector<HTMLElement>('[data-url-mention-target]')
      target?.scrollIntoView({ block: 'center' })
      target?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(frame)
  }, [rendered, mention?.token, content])

  return rendered?.content === content && (!mention || rendered.html.includes('data-url-mention-target')) ? (
    <div
      ref={root}
      class={clsx('khef-content', styles.segmentContent, styles.segmentMarkdown)}
      dangerouslySetInnerHTML={{ __html: rendered.html }}
    />
  ) : <div class={styles.segmentContent}>{mention ? <ExactMentionText content={content} mention={mention} /> : content}</div>
}

function getSearchTerms(query: string): string[] {
  return Array.from(new Set(
    query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean)
  ))
}

function matchesSearchTerms(text: string, terms: string[]): boolean {
  if (terms.length === 0) return true
  const haystack = text.toLocaleLowerCase()
  return terms.every(term => haystack.includes(term))
}

function rawEntrySearchText(entry: SessionEntry, showThinking = true, showTools = true): string {
  if (!entry.message) return ''
  const content = entry.message.content
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : (content || [])
  const parts = [entry.type, entry.message.role, entry.message.model || '']
  for (const block of blocks as SessionContentBlock[]) {
    if (block.type === 'thinking' && !showThinking) continue
    if ((block.type === 'tool_use' || block.type === 'tool_result' || block.type === 'compaction') && !showTools) continue
    parts.push(block.type || '')
    if (block.text) parts.push(block.text)
    if (block.thinking) parts.push(block.thinking)
    if (block.name) parts.push(block.name)
    if (block.input) parts.push(JSON.stringify(block.input))
    if (block.type === 'tool_result') parts.push(toolResultText(block.content))
  }
  return parts.join('\n')
}

function rawEntryKey(entry: SessionEntry): string {
  return entry.uuid
    || entry.leafUuid
    || entry.timestamp
    || `${entry.type}-${entry.message?.role || 'entry'}-${rawEntrySearchText(entry).slice(0, 160)}`
}

function memoryTitleFromChunk(text: string): string {
  const firstLine = text.split('\n').map(line => line.trim()).find(Boolean) || 'Session excerpt'
  return firstLine.length > 90 ? `${firstLine.slice(0, 87).trimEnd()}...` : firstLine
}

function memoryHandleFromTitle(title: string): string {
  return title.toLocaleLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
}

function chunkReplyContent(text: string): string {
  return `${text.trim().replace(/\r\n?/g, '\n').replace(/\n(?:[ \t]*\n)+/g, '\n')}\n\n`
}

function searchExcerptWindows(text: string, terms: string[]): Array<{ start: number; end: number }> {
  if (terms.length === 0 || text.length <= 420) return [{ start: 0, end: text.length }]
  const lower = text.toLocaleLowerCase()
  const windows = terms
    .map(term => {
      const index = lower.indexOf(term)
      return index < 0 ? null : {
        start: Math.max(0, index - 100),
        end: Math.min(text.length, index + term.length + 180),
      }
    })
    .filter((window): window is { start: number; end: number } => window !== null)
    .sort((a, b) => a.start - b.start)

  if (windows.length === 0) return [{ start: 0, end: Math.min(420, text.length) }]

  const merged: Array<{ start: number; end: number }> = []
  for (const window of windows) {
    const previous = merged[merged.length - 1]
    if (previous && window.start <= previous.end + 40) previous.end = Math.max(previous.end, window.end)
    else merged.push({ ...window })
  }

  return merged.slice(0, 4).map(window => {
    const value = text.slice(window.start, window.end)
    return { start: window.start + value.length - value.trimStart().length,
      end: window.end - value.length + value.trimEnd().length }
  })
}

function searchExcerpt(text: string, terms: string[]): string {
  return searchExcerptWindows(text, terms).map(window =>
    `${window.start > 0 ? '…' : ''}${text.slice(window.start, window.end)}${window.end < text.length ? '…' : ''}`).join('\n\n')
}

function speechSearchText(text: string, terms: string[], full: boolean) {
  const windows = full ? [{ start: 0, end: text.length }] : searchExcerptWindows(text, terms)
  return windows.map((window, index) => <>
    {index > 0 && '\n\n'}{window.start > 0 && '…'}
    <span data-tts-source-start={window.start} data-tts-source-end={window.end}>
      {highlightedSearchText(text.slice(window.start, window.end), terms)}
    </span>
    {window.end < text.length && '…'}
  </>)
}

function highlightedSearchText(text: string, terms: string[]) {
  if (terms.length === 0) return text
  const escaped = [...terms]
    .sort((a, b) => b.length - a.length)
    .map(term => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const parts = text.split(new RegExp(`(${escaped.join('|')})`, 'gi'))
  const termSet = new Set(terms.map(term => term.toLocaleLowerCase()))
  return parts.map((part, index) => termSet.has(part.toLocaleLowerCase())
    ? <mark key={index} class={styles.searchHighlight}>{part}</mark>
    : part
  )
}

/** Map model ID to max context window size in tokens */
function getContextWindowSize(model: string | null): number | null {
  if (!model) return null
  // Opus 4.x always has 1M context
  if (model.startsWith('claude-opus-4')) return 1_000_000
  // Sonnet/Haiku default to 200k
  if (model.startsWith('claude-sonnet-4')) return 200_000
  if (model.startsWith('claude-haiku-4')) return 200_000
  if (model.startsWith('claude-3')) return 200_000
  // Codex / GPT
  if (model.includes('gpt-4o') || model.includes('gpt-4')) return 128_000
  if (model.includes('o3') || model.includes('o4')) return 200_000
  return null
}

function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000
    return m === Math.floor(m) ? `${m}M` : `${m.toFixed(1)}M`
  }
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`
  return String(tokens)
}

export function SessionPage({ id, projectId }: SessionPageProps) {
  const { showToast } = useToast()
  const [, setLocation] = useLocation()
  const mentionSearch = useSearch()
  const [session, setSession] = useState<SessionDetail | null>(null)
  const [chunks, setChunks] = useState<SessionChunk[]>([])
  const liveRefreshRef = useRef<{
    id: string
    timer: ReturnType<typeof setTimeout> | null
    inFlight: boolean
    pending: boolean
    active: boolean
  }>({ id, timer: null, inFlight: false, pending: false, active: true })
  const tts = useSpeechSynthesis()
  const [speakingSegmentKey, setSpeakingSegmentKey] = useState<string | null>(null)
  const [speechSelection, setSpeechSelection] = useState<{ key: string; offset: number; text: string } | null>(null)
  const speechSelectionMap = useRef<{ root: Element; text: string; original: string; words: ReturnType<typeof mapSpeechRanges> } | null>(null)
  // One controller for the page, rather than one global speech queue per card.
  useEffect(() => {
    tts.stop()
    setSpeakingSegmentKey(null)
    setSpeechSelection(null)
  }, [id, tts.stop])
  const [isLoading, setIsLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchContextTarget, setSearchContextTarget] = useState<{
    viewMode: 'parsed' | 'raw'
    key: string
  } | null>(null)
  const [sortOrder, setSortOrder] = useState<SortOrder>('desc')
  const [isActive, setIsActive] = useState(false)
  const [isTerminating, setIsTerminating] = useState(false)
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false)
  const [liveMemory, setLiveMemory] = useState<SessionLiveMemory | null>(null)
  const [describeLoading, setDescribeLoading] = useState(false)
  const [describeJobId, setDescribeJobId] = useState<string | null>(null)
  const [contextMenu, setContextMenu] = useState<{
    chunkId: string
    text: string
    position: { x: number; y: number }
  } | null>(null)
  const [replyDraft, setReplyDraft] = useState<{
    sessionId: string
    chunkId: string
    initialContent: string
    content: string
  } | null>(null)
  const [sendingReply, setSendingReply] = useState(false)
  const replyInputRef = useRef<HTMLTextAreaElement>(null)
  const [memoryDraft, setMemoryDraft] = useState<{ chunkId: string; content: string } | null>(null)
  const [memoryProjects, setMemoryProjects] = useState<Project[]>([])
  const [memoryTypes, setMemoryTypes] = useState<MemoryTypeListItem[]>([])
  const [memoryTypeHierarchy, setMemoryTypeHierarchy] = useState<Record<string, string[]>>({})
  const [memoryProjectId, setMemoryProjectId] = useState('')
  const [memoryTitle, setMemoryTitle] = useState('')
  const [memoryHandle, setMemoryHandle] = useState('')
  const [memoryType, setMemoryType] = useState('project-note')
  const [memorySubtype, setMemorySubtype] = useState('')
  const [memoryTags, setMemoryTags] = useState('')
  const [savingMemory, setSavingMemory] = useState(false)
  const sessionTitleLabel = session?.nickname || session?.name || session?.summary
  useDocumentTitle(sessionTitleLabel ? `Session - ${sessionTitleLabel}` : 'Session - Loading')

  // View mode: parsed chunks vs raw JSONL entries
  const [viewMode, setViewMode] = useState<ViewMode>('parsed')
  const [rawEntries, setRawEntries] = useState<SessionEntry[]>([])
  const rawRequestGenerationRef = useRef(0)
  const rawTailCommittedTotalRef = useRef(0)
  const [rawSource, setRawSource] = useState<'original' | 'backup' | undefined>(undefined)
  const [rawFilePath, setRawFilePath] = useState<string | undefined>(undefined)
  const [rawLoading, setRawLoading] = useState(false)
  const [rawTotalCount, setRawTotalCount] = useState(0)
  const [rawLoadedAll, setRawLoadedAll] = useState(false)
  const [rawLoadingMore, setRawLoadingMore] = useState(false)
  const [rawError, setRawError] = useState<string | null>(null)
  const [rawSearchEntries, setRawSearchEntries] = useState<SessionEntry[]>([])
  const [rawSearchLoading, setRawSearchLoading] = useState(false)
  const [rawSearchFor, setRawSearchFor] = useState('')
  const [toggledBlocks, setToggledBlocks] = useState<Set<string>>(new Set())
  const [allExpanded, setAllExpanded] = useState<boolean | null>(true) // null = per-block defaults; true = expand all
  const [showTools, setShowTools] = useState(false)
  const [showCommandsOnly, setShowCommandsOnly] = useState(false)
  const [showBashOnly, setShowBashOnly] = useState(false)

  // Segment type filters
  const [showUser, setShowUser] = useState(true)
  const [showAssistant, setShowAssistant] = useState(true)
  const [showThinking, setShowThinking] = useState(false)
  const searchTerms = useMemo(() => getSearchTerms(searchQuery), [searchQuery])
  const debouncedSearchQuery = useDebounce(searchQuery.trim(), 250)
  const handleSearchChange = useCallback((value: string) => {
    setSearchQuery(value)
    setSearchContextTarget(null)
  }, [])
  const handleViewModeChange = useCallback((mode: ViewMode) => {
    if (mode === viewMode) return
    setViewMode(mode)
    setSearchContextTarget(null)
    rawRequestGenerationRef.current++
    if (mode !== 'raw') {
      setRawEntries([])
      setRawLoading(false)
      setRawLoadingMore(false)
    }
  }, [viewMode])

  useEffect(() => {
    rawRequestGenerationRef.current++
    rawTailCommittedTotalRef.current = 0
    setRawEntries([])
    setRawLoadingMore(false)
    setRawLoadedAll(false)
    setRawTotalCount(0)
    return () => { rawRequestGenerationRef.current++ }
  }, [id])

  // Assistant and model selection for summarization
  const { backends, isLoading: backendsLoading } = useKdagBackends()
  const availableBackends = useMemo(() => backends.filter(b => b.available), [backends])
  const [selectedAssistant, setSelectedAssistant] = useState('claude-code')
  const [selectedModel, setSelectedModel] = useState('')
  const selectedBackend = useMemo(() => backends.find(b => b.key === selectedAssistant), [backends, selectedAssistant])
  const selectedDefaultModel = selectedAssistant === 'claude-code'
    ? getSettings().summary.defaultModel || 'sonnet'
    : selectedAssistant === 'codex-cli'
      ? getSettings().summary.codexDefaultModel
      : ''

  // Short summary label (inline edit)
  const [editingLabel, setEditingLabel] = useState(false)
  const [labelDraft, setLabelDraft] = useState('')
  const labelInputRef = useRef<HTMLInputElement>(null)

  const handleLabelEdit = useCallback(() => {
    setLabelDraft(session?.summary || '')
    setEditingLabel(true)
    setTimeout(() => labelInputRef.current?.focus(), 0)
  }, [session])

  const handleLabelSave = useCallback(async () => {
    if (!session) return
    const trimmed = labelDraft.trim()
    try {
      await patchSession(session.id, { summary: trimmed || undefined })
      setSession(prev => prev ? { ...prev, summary: trimmed || null } : prev)
      showToast('Summary updated')
    } catch {
      showToast('Failed to update summary')
    }
    setEditingLabel(false)
  }, [session, labelDraft, showToast])

  const handleLabelCancel = useCallback(() => {
    setEditingLabel(false)
  }, [])

  // Summary state
  const [summaryData, setSummaryData] = useState<SessionSummaryResponse | null>(null)
  const [summaryExpanded, setSummaryExpanded] = useState(false)
  const [summaryLoading, setSummaryLoading] = useState(false)
  const [summaryEditing, setSummaryEditing] = useState(false)
  // Exact batch/LLM-call counts from POST /api/kdag/job/plan, per mode. The
  // summary endpoint's `batches` is arithmetic (ceil(chars/chunk_size)) and
  // undercounts, because the real run packs greedily on \n\n and never splits a
  // segment. We prefer these and fall back to the estimate while in flight.
  //
  // `session_id` stamps which session the plans belong to — a plan is only ever
  // read when it matches the current session, so a slow response from a
  // previous session can never paint as this one's count.
  // A mode's value of 'empty' is the authoritative "nothing to run" answer from
  // a 400: it disables the control instead of degrading to a stale estimate.
  const [summaryPlan, setSummaryPlan] = useState<{
    session_id?: string
    full?: KdagJobPlan | 'empty'
    incremental?: KdagJobPlan | 'empty'
  }>({})
  // Preflight errors worth surfacing (unexpected 4xx). Transport/5xx stay null
  // so the UI quietly falls back to the marked estimate.
  const [planError, setPlanError] = useState<Partial<Record<'full' | 'incremental', string | null>>>({})
  const [planLoading, setPlanLoading] = useState(false)
  // Monotonic request counter — only the newest in-flight plan request may
  // write state or clear loading. Guards against both overlapping requests and
  // responses that land after the user navigates to another session.
  const planGenerationRef = useRef(0)
  const [summaryMode, setSummaryMode] = useState<'edit' | 'preview'>('edit')
  const [summaryDraft, setSummaryDraft] = useState('')
  const [summarySaving, setSummarySaving] = useState(false)
  const [renderedSummary, setRenderedSummary] = useState('')
  const [renderedSummaryDraft, setRenderedSummaryDraft] = useState('')
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null)

  // Snapshot selector state
  const [viewingSnapshotId, setViewingSnapshotId] = useState<string | null>(null)
  const [snapshotContent, setSnapshotContent] = useState<string | null>(null)
  const [snapshotAssistant, setSnapshotAssistant] = useState<string | null>(null)
  const [renderedSnapshotContent, setRenderedSnapshotContent] = useState('')

  // Summary deletion state
  const [snapshotDeleteConfirm, setSnapshotDeleteConfirm] = useState<string | null>(null)
  const [showDeleteAllSummariesConfirm, setShowDeleteAllSummariesConfirm] = useState(false)
  const [deletingSummary, setDeletingSummary] = useState(false)

  // Navigation state
  const [navPosition, setNavPosition] = useState<{ current: number; total: number } | null>(null)

  // Arrow navigation stays on whichever route shape the user is already on:
  // project-scoped rows keep their /projects/:id prefix (dropping it made the
  // nav bar vanish after one press), and rows opened from the global list stay
  // on /sessions/:id rather than acquiring a prefix mid-walk.
  const sessionUrl = useCallback(
    (sessionId: string) => (projectId ? `/projects/${projectId}/sessions/${sessionId}` : `/sessions/${sessionId}`),
    [projectId]
  )

  // Set up navigation position from context
  useEffect(() => {
    const context = getSessionNavContext()
    if (!context) {
      setNavPosition(null)
      return
    }

    const currentId = String(id)
    const idx = context.ids.indexOf(currentId)
    if (idx === -1) {
      setNavPosition(null)
      return
    }

    if (idx !== context.currentIndex) {
      updateSessionNavIndex(idx)
    }

    setNavPosition(getSessionPositionInfo())
  }, [id, projectId])

  const navigatePrev = useCallback(() => {
    const prevId = getPrevSessionId()
    if (prevId) {
      setLocation(sessionUrl(prevId))
    }
  }, [setLocation, sessionUrl])

  const navigateNext = useCallback(() => {
    const nextId = getNextSessionId()
    if (nextId) {
      setLocation(sessionUrl(nextId))
    }
  }, [setLocation, sessionUrl])

  // Get stored back URL and clear it (only used when not in project context)
  const [storedBackUrl] = useState(() => {
    if (projectId) return null // Don't use session storage when in project context
    const session = loadSession()
    const stored = session.sessionBackUrl
    if (stored) {
      saveSession({ sessionBackUrl: null })
    }
    return stored
  })

  // Compute back URL: ?from param > session storage > sessions list > /sessions
  const backUrl = (() => {
    const params = new URLSearchParams(window.location.search)
    const from = params.get('from')
    if (from) return decodeURIComponent(from)
    if (projectId) return `/sessions?project=${projectId}`
    return storedBackUrl || '/sessions'
  })()

  useEffect(() => {
    let cancelled = false

    async function load() {
      setIsLoading(true)
      setError(null)
      setReplyDraft(null)
      setSummaryExpanded(false)
      setSummaryEditing(false)
      setSummaryData(null)
      setViewingSnapshotId(null)
      setSnapshotContent(null)
      setSnapshotAssistant(null)

      try {
        const response = await getSession(id)
        if (cancelled) return

        setSession(response.session)
        setChunks(response.chunks || [])
      } catch (err: any) {
        if (cancelled) return
        setError(err.message || 'Failed to load session')
      } finally {
        if (!cancelled) setIsLoading(false)
      }
    }

    load()

    return () => {
      cancelled = true
    }
  }, [id])

  // Check whether the session is actively running in *another* terminal.
  // We only gate the in-browser Connect button when:
  //   1. The row has a live heartbeat pid (rules out mtime-only Tier 3 entries),
  //      and
  //   2. The pid is NOT owned by our own PTY daemon (rules out the in-browser
  //      claude we just spawned ourselves — that's a reattach, not a conflict).
  useEffect(() => {
    if (!session) return
    let mounted = true
    getActiveSessions(session.project ? { project_id: session.project.id } : undefined)
      .then((data) => {
        if (mounted) {
          const row = (data.sessions || []).find(s => s.id === session.id)
          setIsActive(!!row && row.pid != null && !row.pid_is_self)
        }
      })
      .catch(() => {})
    return () => { mounted = false }
  }, [session?.id])

  // Fetch live phys_footprint for the session's PID (server hits a 30s cache).
  useEffect(() => {
    if (!session?.id || session.pid == null) {
      setLiveMemory(null)
      return
    }
    let mounted = true
    getSessionLiveMemory(session.id)
      .then((data) => { if (mounted) setLiveMemory(data) })
      .catch(() => { if (mounted) setLiveMemory(null) })
    return () => { mounted = false }
  }, [session?.id, session?.pid])

  const RAW_PAGE_SIZE = 500

  // Load raw entries when switching to raw mode — loads newest page first.
  // Uses the assistant-agnostic /sessions/:id/raw endpoint which resolves
  // file_path from the synced sessions row (works for both Claude and Codex).
  useEffect(() => {
    if (viewMode !== 'raw' || !session?.id) return
    let mounted = true
    const generation = rawRequestGenerationRef.current
    setRawLoading(true)
    setRawEntries([])
    setRawLoadedAll(false)
    setRawTotalCount(0)
    rawTailCommittedTotalRef.current = 0
    setRawError(null)

    // Fetch last page: first call gets total_count, second fetches from the end
    getSessionRaw(session.id, { limit: 1, offset: 0 })
      .then(meta => {
          if (!mounted || generation !== rawRequestGenerationRef.current) return
        const total = meta.pagination?.total_count ?? 0
        setRawTotalCount(total)
          rawTailCommittedTotalRef.current = total
        if (total === 0) {
          setRawLoadedAll(true)
          return
        }
        const offset = Math.max(0, total - RAW_PAGE_SIZE)
        return getSessionRaw(session.id, { limit: RAW_PAGE_SIZE, offset })
          .then(data => {
              if (!mounted || generation !== rawRequestGenerationRef.current) return
            setRawEntries(normalizeRawEntries(data.session?.entries || [], session.assistant?.handle))
            setRawSource(data.session?.source)
            setRawFilePath(data.session?.file_path)
            setRawLoadedAll(offset === 0)
          })
      })
      .catch((err) => {
          if (mounted && generation === rawRequestGenerationRef.current) {
          setRawEntries([])
          setRawLoadedAll(true)
          const msg = err?.message || ''
          if (msg.includes('404') || msg.toLowerCase().includes('not found')) {
            setRawError('Session file no longer exists on disk. The parsed view still has cached message chunks.')
          } else {
            setRawError(`Failed to load raw transcript: ${msg || 'Unknown error'}`)
          }
        }
      })
      .finally(() => {
          if (mounted && generation === rawRequestGenerationRef.current) setRawLoading(false)
      })

    return () => { mounted = false }
  }, [viewMode, session?.id])

  // Raw browsing intentionally loads only the newest page, but find must scan
  // the whole transcript. The API streams the JSONL and returns only matching
  // entries, including matches inside tool inputs and tool-result payloads.
  useEffect(() => {
    if (viewMode !== 'raw' || !session?.id || !debouncedSearchQuery) {
      setRawSearchEntries([])
      setRawSearchFor('')
      setRawSearchLoading(false)
      return
    }

    let mounted = true
    setRawSearchLoading(true)
    getSessionRaw(session.id, {
      q: debouncedSearchQuery,
      limit: Math.max(rawTotalCount, RAW_PAGE_SIZE),
      offset: 0,
    })
      .then(data => {
        if (!mounted) return
        setRawSearchEntries(normalizeRawEntries(data.session?.entries || [], session.assistant?.handle))
        setRawSearchFor(debouncedSearchQuery)
      })
      .catch(() => {
        if (!mounted) return
        setRawSearchEntries([])
        setRawSearchFor(debouncedSearchQuery)
      })
      .finally(() => {
        if (mounted) setRawSearchLoading(false)
      })

    return () => { mounted = false }
  }, [viewMode, session?.id, session?.assistant?.handle, debouncedSearchQuery, rawTotalCount])

  // Refresh raw entries tail — append new entries that appeared since last load.
  // Triggered by SSE `session.updated` deltas so the Raw view stays live like Parsed.
  const refreshRawTail = useCallback(async () => {
    if (viewMode !== 'raw' || !session?.id) return
    if (rawLoading) return
    const generation = rawRequestGenerationRef.current
    try {
      while (generation === rawRequestGenerationRef.current) {
        const meta = await getSessionRaw(session.id, { limit: 1, offset: 0 })
        if (generation !== rawRequestGenerationRef.current) return
        const newTotal = meta.pagination?.total_count ?? 0
        const previousTotal = rawTailCommittedTotalRef.current
        if (newTotal <= previousTotal) return
        const delta = newTotal - previousTotal
        const data = await getSessionRaw(session.id, { limit: delta, offset: previousTotal })
        if (generation !== rawRequestGenerationRef.current) return
        // Another refresh appended first; retry from its new offset.
        if (rawTailCommittedTotalRef.current !== previousTotal) continue
        const newer = normalizeRawEntries(data.session?.entries || [], session.assistant?.handle)
        rawTailCommittedTotalRef.current = newTotal
        if (newer.length > 0) setRawEntries(prev => [...prev, ...newer])
        setRawTotalCount(newTotal)
        return
      }
    } catch {
      // Silent — next delta or manual refresh will retry
    }
  }, [viewMode, session?.id, session?.assistant?.handle, rawLoading])

  // Load more (older) raw entries
  const loadMoreRaw = useCallback(async () => {
    if (!session?.id || rawLoadedAll || rawLoadingMore) return
    const generation = rawRequestGenerationRef.current
    setRawLoadingMore(true)
    try {
      // Current entries are from offset..total. Load the page before that.
      const currentOldestOffset = rawTotalCount - rawEntries.length
      const nextOffset = Math.max(0, currentOldestOffset - RAW_PAGE_SIZE)
      const nextLimit = currentOldestOffset - nextOffset
      if (nextLimit <= 0) { setRawLoadedAll(true); return }

      const data = await getSessionRaw(session.id, { limit: nextLimit, offset: nextOffset })
      if (generation !== rawRequestGenerationRef.current) return
      const older = normalizeRawEntries(data.session?.entries || [], session.assistant?.handle)
      // Prepend older entries (they come before the existing ones in file order)
      setRawEntries(prev => [...older, ...prev])
      if (nextOffset === 0) setRawLoadedAll(true)
    } catch {
      // silent
    } finally {
      if (generation === rawRequestGenerationRef.current) setRawLoadingMore(false)
    }
  }, [session?.id, rawEntries.length, rawTotalCount, rawLoadedAll, rawLoadingMore])

  const openRawResultContext = useCallback(async (entry: SessionEntry) => {
    if (!session?.id) return
    const generation = rawRequestGenerationRef.current
    const target = { viewMode: 'raw' as const, key: rawEntryKey(entry) }
    setAllExpanded(true)
    setToggledBlocks(new Set())
    if (rawLoadedAll) {
      setSearchContextTarget(target)
      return
    }

    setRawLoading(true)
    try {
      const data = await getSessionRaw(session.id, {
        limit: Math.max(rawTotalCount, RAW_PAGE_SIZE),
        offset: 0,
      })
      if (generation !== rawRequestGenerationRef.current) return
      setRawEntries(normalizeRawEntries(data.session?.entries || [], session.assistant?.handle))
      setRawLoadedAll(true)
      setSearchContextTarget(target)
    } catch (err: any) {
      if (generation === rawRequestGenerationRef.current) showToast(err?.message || 'Could not load transcript context', undefined, { variant: 'error' })
    } finally {
      if (generation === rawRequestGenerationRef.current) setRawLoading(false)
    }
  }, [session?.id, session?.assistant?.handle, rawLoadedAll, rawTotalCount, showToast])

  // Pre-filter and sort raw entries for virtualized rendering
  const rawContextOpen = searchContextTarget?.viewMode === 'raw'
  const filteredRawEntries = useMemo(() => {
    const sourceEntries = rawContextOpen
      ? rawEntries
      : searchTerms.length > 0 ? rawSearchEntries : rawEntries
    const sorted = sortOrder === 'desc' ? [...sourceEntries].reverse() : sourceEntries
    return sorted.filter(entry => {
      if (!entry.message) return false
      if (!showUser && entry.type === 'user') return false
      if (!showAssistant && entry.type === 'assistant') return false
      if (searchTerms.length > 0 && !rawContextOpen) {
        const text = rawEntrySearchText(entry, showThinking, showTools)
        if (!matchesSearchTerms(text, searchTerms)) return false
      }
      if (showBashOnly) {
        if (entry.type !== 'assistant') return false
        const blocks = Array.isArray(entry.message.content) ? entry.message.content : []
        return blocks.some((b: SessionContentBlock) => b.type === 'tool_use' && (b.name === 'Bash' || b.input?.command))
      }
      if (showCommandsOnly) {
        const blocks = Array.isArray(entry.message.content) ? entry.message.content : []
        const hasBash = blocks.some((b: SessionContentBlock) => b.type === 'tool_use' && (b.name === 'Bash' || b.input?.command))
        const hasBashResult = blocks.some((b: SessionContentBlock) => b.type === 'tool_result')
        return hasBash || hasBashResult
      }
      const blocks = Array.isArray(entry.message.content) ? entry.message.content : []
      if (blocks.length > 0) {
        const hasVisibleBlock = blocks.some((b: SessionContentBlock) => {
          if (b.type === 'text' && b.text) return true
          if (b.type === 'thinking' && b.thinking && showThinking) return true
          if ((b.type === 'tool_use' || b.type === 'tool_result') && showTools) return true
          if (b.type === 'compaction' && showTools) return true
          return false
        })
        if (!hasVisibleBlock) return false
      } else if (typeof entry.message.content === 'string' && !entry.message.content.trim()) {
        return false
      }
      return true
    })
  }, [rawEntries, rawSearchEntries, rawContextOpen, searchTerms, sortOrder, showUser, showAssistant, showThinking, showTools, showBashOnly, showCommandsOnly])

  const rawSearchPending = viewMode === 'raw' && searchTerms.length > 0 && (
    rawSearchLoading || rawSearchFor !== debouncedSearchQuery || debouncedSearchQuery !== searchQuery.trim()
  )

  // SSE handles live updates; a single-file sync recovers missed watcher events.
  useEffect(() => {
    if (!isActive || !session) return
    let mounted = true
    let inFlight = false

    const refresh = async () => {
      if (inFlight || document.visibilityState === 'hidden') return
      inFlight = true
      try {
        try { await syncSession(id) } catch { /* Continue with the latest stored session. */ }
        const response = await getSession(id)
        if (!mounted) return
        setSession(response.session)
        setChunks(response.chunks || [])
        if (viewMode === 'raw') void refreshRawTail()
      } catch {
        // Silent — polling failure is non-critical
      } finally {
        inFlight = false
      }
    }
    const poll = setInterval(() => void refresh(), 60_000)
    const onVisibilityChange = () => { if (document.visibilityState === 'visible') void refresh() }
    document.addEventListener('visibilitychange', onVisibilityChange)

    return () => {
      mounted = false
      clearInterval(poll)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [isActive, session?.id, id, viewMode, refreshRawTail])

  const stopSummaryPolling = useCallback(() => {
    if (pollRef.current) {
      clearInterval(pollRef.current)
      pollRef.current = null
    }
  }, [])

  const refreshSummary = useCallback(async (sessionId: string) => {
    try {
      const data = await getSessionSummary(sessionId)
      const wasPolling = pollRef.current !== null
      setSummaryData(data)

      if (wasPolling && data.summary && (!data.job || data.job.status === 'completed')) {
        setSummaryExpanded(true)
      }

      if (data.job && (data.job.status === 'pending' || data.job.status === 'running')) {
        if (!pollRef.current) {
          pollRef.current = setInterval(() => { void refreshSummary(sessionId) }, 3000)
        }
      } else {
        stopSummaryPolling()
      }
    } catch {
      setSummaryData(null)
      stopSummaryPolling()
    }
  }, [stopSummaryPolling])

  // Fetch summary on load + poll while job is pending/running
  useEffect(() => {
    if (!session) return
    void refreshSummary(session.id)
    return () => {
      stopSummaryPolling()
    }
  }, [session?.id, refreshSummary, stopSummaryPolling])

  // Exact batch count via the plan (dry-run) endpoint. The summary endpoint's
  // `batches` is arithmetic and undercounts, so we overwrite it with the real
  // greedy-split count. Deliberately NOT on the 10s active-session poll —
  // prepareJob assembles the full transcript server-side, which is fine
  // on-demand but not on a timer. Staleness between paints is bounded by the
  // modal-open refetch below, which is the authoritative count before create.
  //
  // Concurrency: the load effect and a modal click can both be in flight, and
  // the user can navigate mid-request. Every call takes a monotonic generation;
  // only the newest generation may write state or clear loading, so a stale
  // response can never repaint a newer session's count or prematurely enable
  // Confirm. Plans are keyed by session id as well as mode so a previous
  // session's exact count is never shown as this session's.
  const fetchPlan = useCallback(async (sessionId: string, mode: 'full' | 'incremental') => {
    const generation = ++planGenerationRef.current
    const isCurrent = () => planGenerationRef.current === generation
    setPlanLoading(true)
    try {
      const { plan } = await planSessionSummary(sessionId, mode)
      if (!isCurrent()) return null
      setSummaryPlan(prev => ({ ...prev, session_id: sessionId, [mode]: plan }))
      setPlanError(prev => ({ ...prev, [mode]: null }))
      return plan
    } catch (err: any) {
      if (!isCurrent()) return null
      const status = err?.response?.status
      const message = typeof err?.message === 'string' ? err.message : ''
      // A 400 whose body says there is nothing new is AUTHORITATIVE, not a
      // failure: the exact endpoint has confirmed an incremental run would have
      // no input. Record it as a hard zero so the control disables, rather than
      // falling back to a stale non-zero estimate and letting the user confirm
      // a request we already know will 400.
      if (status === 400 && /no new session content/i.test(message)) {
        setSummaryPlan(prev => ({ ...prev, session_id: sessionId, [mode]: 'empty' }))
        setPlanError(prev => ({ ...prev, [mode]: null }))
        return null
      }
      // Any OTHER client error (4xx) is a real preflight failure — surface it
      // and keep Confirm disabled rather than silently degrading to the
      // estimate. /job/plan has a documented 409 surface (job already
      // completed) alongside its 400s, so this must not be narrowed to 400.
      // Only transport failures and 5xx fall back to the marked estimate.
      const isClientError = typeof status === 'number' && status >= 400 && status < 500
      setSummaryPlan(prev => {
        const next = { ...prev }
        delete next[mode]
        return next
      })
      setPlanError(prev => ({
        ...prev,
        [mode]: isClientError
          ? (message || `Preflight failed (${status})`)
          : null, // transport/5xx: no error banner, fall back to the estimate
      }))
      return null
    } finally {
      // Only the newest request owns the loading flag — an older one finishing
      // must not enable Confirm while the current request is still pending.
      if (isCurrent()) setPlanLoading(false)
    }
  }, [])

  // Once the summary resolves we know which mode the visible control would run
  // (incremental when a summary exists, else full) — plan exactly that one so
  // the badge is exact on first paint.
  useEffect(() => {
    if (!session || !summaryData) return
    const jobBusy = summaryData.job?.status === 'pending' || summaryData.job?.status === 'running'
    if (jobBusy) return
    const mode: 'full' | 'incremental' = summaryData.summary ? 'incremental' : 'full'
    void fetchPlan(session.id, mode)
  }, [session?.id, summaryData?.summary?.id, summaryData?.job?.status, fetchPlan])

  // Drop plans belonging to a previous session immediately on navigation, so
  // the badge falls back to the estimate rather than showing the prior
  // session's exact count while the new request is in flight.
  useEffect(() => {
    planGenerationRef.current++
    setSummaryPlan({})
    setPlanError({})
    setPlanLoading(false)
  }, [session?.id])

  // Cleanup polling on unmount
  useEffect(() => {
    return () => {
      if (pollRef.current) {
        clearInterval(pollRef.current)
        pollRef.current = null
      }
    }
  }, [])

  // Render summary content as markdown (view mode)
  useEffect(() => {
    const content = summaryData?.summary?.content
    if (!content) { setRenderedSummary(''); return }
    let active = true
    renderMarkdown(content)
      .then(html => { if (active) setRenderedSummary(html) })
      .catch(() => { if (active) setRenderedSummary(content) })
    return () => { active = false }
  }, [summaryData?.summary?.content])

  // Render snapshot content as markdown (when viewing non-current snapshot)
  useEffect(() => {
    if (!snapshotContent) { setRenderedSnapshotContent(''); return }
    let active = true
    renderMarkdown(snapshotContent)
      .then(html => { if (active) setRenderedSnapshotContent(html) })
      .catch(() => { if (active) setRenderedSnapshotContent(snapshotContent) })
    return () => { active = false }
  }, [snapshotContent])

  // Render edit draft as markdown (preview mode)
  useEffect(() => {
    if (!summaryEditing || !summaryDraft) { setRenderedSummaryDraft(''); return }
    let active = true
    renderMarkdown(summaryDraft)
      .then(html => { if (active) setRenderedSummaryDraft(html) })
      .catch(() => { if (active) setRenderedSummaryDraft(summaryDraft) })
    return () => { active = false }
  }, [summaryEditing, summaryDraft])


  const handleSummarize = useCallback(async (mode: 'full' | 'incremental' | 'consolidate' = 'full') => {
    if (!session) return
    setSummaryLoading(true)
    try {
      // Always create a fresh job. Session summaries are time-dependent: the
      // transcript grows as new chunks are synced, so resuming a prior failed
      // job would reuse stale batch outputs against the frozen old transcript.
      // For mid-run transient failures on the *same* transcript, use
      // handleRetryFailed instead (resumes completed batches of the same job).
      const modelOpt = selectedModel ? selectedModel : undefined

      const { job } = await createKdagJob({
        job_type: 'session_summary',
        session_id: session.id,
        assistant_handle: selectedAssistant,
        model: modelOpt,
        mode,
      })
      // Start execution
      await runKdagJob(job.id, { model: modelOpt })
      // Set initial polling state — carry forward the session identity block
      // (added to /api/sessions/:id/summary so MCP callers can read it).
      // refreshSummary() will overwrite this with the authoritative server copy.
      setSummaryData({
        session: summaryData?.session ?? {
          id: session.id,
          nickname: session.nickname ?? null,
          project_handle: session.project?.handle ?? null,
          project_name: session.project?.name ?? null,
          assistant_handle: session.assistant?.handle ?? '',
        },
        identity: summaryData?.identity ?? null,
        summary: null,
        snapshots: summaryData?.snapshots || [],
        job: { id: job.id, run_id: null, status: 'running' as KdagJobStatus, error: null, duration_ms: null, created_at: job.created_at, step_progress: null },
        batches: summaryData?.batches ?? { total: 0, new: 0 },
      })
      void refreshSummary(session.id)
    } catch (err: any) {
      // If 409, a job already exists — just refresh
      if (err?.response?.status === 409) {
        void refreshSummary(session.id)
      } else if (err?.response?.status === 400) {
        let detail = ''
        try {
          const body = await err.response.json()
          detail = body?.error || ''
        } catch {}
        showToast(detail || 'Could not start summary job')
      } else {
        showToast(err?.message || 'Failed to summarize session')
      }
    } finally {
      setSummaryLoading(false)
    }
  }, [session, selectedAssistant, selectedModel, summaryData?.job, summaryData?.snapshots, refreshSummary, showToast])

  const handleRetryFailed = useCallback(async () => {
    if (!session) return
    const failedJobId = summaryData?.job?.id
    if (!failedJobId || summaryData?.job?.status !== 'failed') return

    setSummaryLoading(true)
    try {
      const modelOpt = selectedModel ? selectedModel : undefined
      await retryKdagJob(failedJobId, { assistant_handle: selectedAssistant, model: modelOpt })
      setSummaryData(prev => prev && prev.job ? {
        ...prev,
        job: { ...prev.job, status: 'running' as KdagJobStatus, error: null },
      } : prev)
      void refreshSummary(session.id)
    } catch (err: any) {
      showToast(err?.message || 'Failed to retry summary job')
    } finally {
      setSummaryLoading(false)
    }
  }, [session, selectedAssistant, selectedModel, summaryData?.job, refreshSummary, showToast])

  const handleDescribe = useCallback(async () => {
    if (!session) return
    setDescribeLoading(true)
    try {
      const { job } = await createKdagJob({
        definition_key: 'describe-session',
        inputs: { session_id: session.id },
      })
      await runKdagJob(job.id)
      setDescribeJobId(job.id)
    } catch {
      setDescribeLoading(false)
    }
  }, [session])

  // Poll for describe job completion
  useEffect(() => {
    if (!describeJobId) return
    let mounted = true
    const poll = setInterval(async () => {
      try {
        const jobData = await getKdagJob(describeJobId)
        if (!mounted) return
        const latestRun = jobData.runs?.[jobData.runs.length - 1]
        const status = latestRun?.status
        if (status === 'completed' || status === 'failed') {
          // Refresh session to pick up the new summary label
          const response = await getSession(id)
          if (mounted) setSession(response.session)
          setDescribeLoading(false)
          setDescribeJobId(null)
        }
      } catch {}
    }, 3000)
    return () => { mounted = false; clearInterval(poll) }
  }, [describeJobId, id])

  const handleSummaryEdit = useCallback(() => {
    if (summaryData?.summary) {
      setSummaryDraft(summaryData.summary.content)
      setSummaryMode('edit')
      setSummaryEditing(true)
      setSummaryExpanded(true) // editing implies viewing the body
    }
  }, [summaryData?.summary])

  const handleSummarySave = useCallback(async () => {
    if (!session || !summaryDraft.trim()) return
    setSummarySaving(true)
    try {
      const { summary } = await updateSessionSummary(session.id, summaryDraft)
      setSummaryData(prev => prev ? {
        ...prev,
        summary: {
          ...prev.summary!,
          content: summary.content,
          updated_at: summary.updated_at,
        },
      } : prev)
      setSummaryEditing(false)
    } catch {
      // stay in edit mode on failure
    } finally {
      setSummarySaving(false)
    }
  }, [session, summaryDraft])

  const handleSummaryCancel = useCallback(() => {
    setSummaryEditing(false)
    setSummaryDraft('')
  }, [])

  const handleSnapshotChange = useCallback(async (snapshotId: string) => {
    if (!session || !summaryData) return

    // Switch back to current
    if (!snapshotId || snapshotId === summaryData.summary?.id) {
      setViewingSnapshotId(null)
      setSnapshotContent(null)
      setSnapshotAssistant(null)
      setSummaryEditing(false)
      return
    }

    setViewingSnapshotId(snapshotId)
    setSummaryEditing(false)
    setSummaryExpanded(true) // picking a snapshot implies viewing its body
    try {
      const { snapshot } = await getSessionSummarySnapshot(session.id, snapshotId)
      setSnapshotContent(snapshot.content)
      setSnapshotAssistant(snapshot.assistant_handle)
    } catch {
      setSnapshotContent(null)
      setSnapshotAssistant(null)
    }
  }, [session, summaryData])

  const handleDeleteSnapshot = useCallback(async (snapshotId: string) => {
    if (!session) return
    setDeletingSummary(true)
    try {
      await deleteSessionSummarySnapshot(session.id, snapshotId)
      setViewingSnapshotId(null)
      setSnapshotContent(null)
      setSnapshotAssistant(null)
      setSummaryEditing(false)
      await refreshSummary(session.id)
      showToast('Snapshot deleted')
    } catch (err: any) {
      showToast(err?.message || 'Failed to delete snapshot')
    } finally {
      setDeletingSummary(false)
      setSnapshotDeleteConfirm(null)
    }
  }, [session, refreshSummary, showToast])

  const handleDeleteAllSummaries = useCallback(async () => {
    if (!session) return
    setDeletingSummary(true)
    try {
      await deleteSessionSummary(session.id)
      setSummaryData(null)
      setViewingSnapshotId(null)
      setSnapshotContent(null)
      setSnapshotAssistant(null)
      setSummaryEditing(false)
      setSummaryExpanded(false)
      showToast('All summaries deleted')
    } catch (err: any) {
      showToast(err?.message || 'Failed to delete summaries')
    } finally {
      setDeletingSummary(false)
      setShowDeleteAllSummariesConfirm(false)
    }
  }, [session, showToast])

  const [copiedMarkdown, setCopiedMarkdown] = useState(false)
  const [copiedSlack, setCopiedSlack] = useState(false)
  const [copiedAll, setCopiedAll] = useState(false)

  const handleCopyMarkdown = useCallback(async () => {
    if (!session) return
    try {
      const { text } = await exportSessionSummary(session.id, 'markdown')
      await navigator.clipboard.writeText(text)
      setCopiedMarkdown(true)
      setTimeout(() => setCopiedMarkdown(false), 2000)
    } catch (err) {
      console.error('Markdown copy failed:', err)
    }
  }, [session])

  const handleCopySlack = useCallback(async () => {
    if (!session) return
    try {
      const { text } = await exportSessionSummary(session.id, 'slack')
      await navigator.clipboard.writeText(text)
      setCopiedSlack(true)
      setTimeout(() => setCopiedSlack(false), 2000)
    } catch (err) {
      console.error('Slack copy failed:', err)
    }
  }, [session])

  const handleCopyAll = useCallback(async () => {
    if (!session) return
    try {
      const { text } = await exportSessionSummary(session.id, 'markdown', 'all')
      await navigator.clipboard.writeText(text)
      setCopiedAll(true)
      setTimeout(() => setCopiedAll(false), 2000)
    } catch (err) {
      console.error('All summaries copy failed:', err)
    }
  }, [session])

  // Chat input state
  const [isSending, setIsSending] = useState(false)
  const conversationRef = useRef<HTMLDivElement>(null)
  useTtsHighlight(conversationRef, tts, viewMode === 'parsed' && !!speakingSegmentKey,
    speakingSegmentKey ? `[data-tts-segment="${CSS.escape(speakingSegmentKey)}"] [data-tts-content]` : undefined)

  const refreshSession = useCallback(async () => {
    try {
      await triggerSessionSync({ force: true })
      const response = await getSession(id)
      setSession(response.session)
      setChunks(response.chunks || [])
    } catch {
      // Silent
    }
  }, [id])

  useEffect(() => {
    const state = { id, timer: null as ReturnType<typeof setTimeout> | null, inFlight: false, pending: false, active: true }
    liveRefreshRef.current = state
    return () => {
      state.active = false
      if (state.timer) clearTimeout(state.timer)
    }
  }, [id])

  const latestRawRefreshRef = useRef({ viewMode, refreshRawTail })
  latestRawRefreshRef.current = { viewMode, refreshRawTail }

  const scheduleLiveRefresh = useCallback(() => {
    const state = liveRefreshRef.current
    if (!state.active || state.id !== id) return
    if (state.inFlight) { state.pending = true; return }
    if (state.timer) return
    state.timer = setTimeout(async () => {
      state.timer = null
      state.inFlight = true
      try {
        const response = await getSession(id)
        if (!state.active || liveRefreshRef.current !== state) return
        setSession(response.session)
        setChunks(response.chunks || [])
        const rawRefresh = latestRawRefreshRef.current
        if (rawRefresh.viewMode === 'raw') void rawRefresh.refreshRawTail()
      } catch {
        // The next delta or fallback poll will retry.
      } finally {
        state.inFlight = false
        if (state.pending && state.active) {
          state.pending = false
          scheduleLiveRefresh()
        }
      }
    }, 250)
  }, [id])

  // Live updates: refetch session data when the watcher pushes a delta for this session.
  const liveRooms = useMemo(
    () => (session?.id ? [`session:${session.id}`] : []),
    [session?.id]
  )
  useLiveUpdates(
    liveRooms,
    useCallback(
      (_room, delta) => {
        if (delta.type !== 'session.updated' && delta.type !== 'session.ended') return
        scheduleLiveRefresh()
      },
      [scheduleLiveRefresh]
    )
  )

  const handleSendMessage = useCallback(async (content: string) => {
    if (!session || !isActive) return
    setIsSending(true)
    try {
      await sendLiveMessage(session.id, content)
      showToast('Message sent')
    } catch (err: any) {
      showToast(err.message || 'Failed to send message')
    } finally {
      setIsSending(false)
    }
  }, [session, isActive, showToast])

  const openChunkReply = useCallback((chunkId: string, text: string) => {
    if (!session) return
    const initialContent = chunkReplyContent(text)
    setReplyDraft({ sessionId: session.id, chunkId, initialContent, content: initialContent })
  }, [session])

  useEffect(() => {
    if (!replyDraft) return
    const frame = requestAnimationFrame(() => {
      const input = replyInputRef.current
      if (!input) return
      input.focus()
      input.setSelectionRange(input.value.length, input.value.length)
    })
    return () => cancelAnimationFrame(frame)
  }, [replyDraft?.chunkId])

  const handleSendChunkReply = useCallback(async () => {
    if (!replyDraft || sendingReply || replyDraft.content.trim() === replyDraft.initialContent.trim()) return
    setSendingReply(true)
    try {
      await sendLiveMessage(replyDraft.sessionId, replyDraft.content.trim())
      setReplyDraft(null)
      showToast('Message sent')
    } catch (err: any) {
      showToast(err?.message || 'Failed to send message', undefined, { variant: 'error' })
    } finally {
      setSendingReply(false)
    }
  }, [replyDraft, sendingReply, showToast])

  const handleTerminate = useCallback(async () => {
    if (!session || !isActive) return
    setIsTerminating(true)
    try {
      await terminateActiveSession(session.id)
      setIsActive(false)
      showToast('Session terminated')
    } catch {
      showToast('Failed to terminate session')
    } finally {
      setIsTerminating(false)
    }
  }, [session, isActive, showToast])

  const handleDelete = useCallback(async () => {
    if (!session) return
    try {
      await bulkDeleteSessions('claude-code', { sessionIds: [session.id] })
      // Navigate back to the sessions list
      const backUrl = projectId
        ? `/projects/${projectId}/sessions`
        : '/assistants/claude-code/sessions'
      setLocation(backUrl)
    } catch (err: any) {
      showToast(err.message || 'Failed to delete session')
    } finally {
      setShowDeleteConfirm(false)
    }
  }, [session, projectId, setLocation, showToast])

  const openSaveToMemory = useCallback((chunkId: string, content: string) => {
    setMemoryDraft({ chunkId, content })
    setMemoryTitle(memoryTitleFromChunk(content))
    setMemoryHandle('')
    setMemoryType('project-note')
    setMemorySubtype('')
    setMemoryTags('')
    setMemoryProjectId(session?.project?.id || '')

    if (memoryProjects.length === 0) {
      void getProjects().then(projects => {
        const sorted = [...projects].sort((a, b) => a.name.localeCompare(b.name))
        setMemoryProjects(sorted)
        setMemoryProjectId(current => current || session?.project?.id || sorted[0]?.id || '')
      }).catch(() => showToast('Could not load projects'))
    }
    if (memoryTypes.length === 0) {
      void getMemoryTypes().then(types => {
        setMemoryTypes(types)
        setMemoryTypeHierarchy(buildTypeHierarchy(types).hierarchy)
      }).catch(() => showToast('Could not load memory types'))
    }
  }, [memoryProjects.length, memoryTypes.length, session?.project?.id, showToast])

  const handleSaveToMemory = useCallback(async () => {
    if (!memoryDraft || !memoryProjectId || !memoryTitle.trim()) return
    setSavingMemory(true)
    try {
      const effectiveType = (memorySubtype || memoryType) as MemoryType
      const memory = await createMemory(memoryProjectId, {
        handle: memoryHandle.trim() || memoryHandleFromTitle(memoryTitle),
        title: memoryTitle.trim(),
        content: memoryDraft.content,
        type: effectiveType,
        parent_type: memorySubtype ? memoryType : null,
        tags: memoryTags.split(',').map(tag => tag.trim()).filter(Boolean),
      })
      setMemoryDraft(null)
      showToast('Saved to memory', {
        label: 'View',
        onClick: () => setLocation(`/memories/${memory.id}`),
      }, { persistent: true })
    } catch (err: any) {
      showToast(err?.message || 'Failed to save memory', undefined, { variant: 'error' })
    } finally {
      setSavingMemory(false)
    }
  }, [memoryDraft, memoryProjectId, memoryTitle, memoryHandle, memorySubtype, memoryType, memoryTags, setLocation, showToast])

  // Summarize modal state
  const [showSummarizeModal, setShowSummarizeModal] = useState(false)
  // Which summarize flow the modal will run on confirm. 'full' = regenerate
  // from scratch (the "Summarize" empty-state button); 'incremental' = fold in
  // session content since the last summary (the "New Summary" button). The
  // modal hosts the assistant + model pickers for both.
  const [summarizeModalMode, setSummarizeModalMode] = useState<'full' | 'incremental'>('full')
  // (plan state lives with the other summary state, above)

  const jobStatus = summaryData?.job?.status
  const hasSummary = !!summaryData?.summary
  const jobActive = jobStatus === 'pending' || jobStatus === 'running'
  const jobFailed = jobStatus === 'failed'
  const stepProgress = summaryData?.job?.step_progress

  // Snapshot viewing state
  const isViewingOldSnapshot = viewingSnapshotId !== null && viewingSnapshotId !== summaryData?.summary?.id
  const displayedContent = isViewingOldSnapshot ? renderedSnapshotContent : renderedSummary
  const displayedAssistant = isViewingOldSnapshot ? snapshotAssistant : summaryData?.summary?.assistant_handle
  const displayedSnapshotId = isViewingOldSnapshot ? viewingSnapshotId : summaryData?.summary?.id
  const snapshotsList = summaryData?.snapshots || []
  const identity = summaryData?.identity ?? null
  const identityCurrentHolder = identity?.members.find(member => member.is_current) ?? null

  // Keyboard navigation
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Cmd/Ctrl+F is intentionally left to the browser's native page find.
      if (replyDraft) {
        if (e.key === 'Escape') {
          e.preventDefault()
          if (!sendingReply) setReplyDraft(null)
        }
        return
      }

      const target = e.target as HTMLElement | null
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        target?.isContentEditable
      ) return

      if (e.key === 'Escape') {
        if (summaryEditing) {
          handleSummaryCancel()
        } else {
          setLocation(backUrl)
        }
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault()
        navigatePrev()
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        navigateNext()
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [backUrl, setLocation, navigatePrev, navigateNext, summaryEditing, handleSummaryCancel, replyDraft, sendingReply])

  // Session age: wall-clock span from the session's first message to its last.
  // A session resumed across many days (and reset by /compact along the way)
  // legitimately spans weeks, so roll hours into days past 24h — "1456h 15m"
  // reads as "60d 16h" instead of an unreadable hour count.
  const formatAge = (startedAt: string | null, endedAt: string | null) => {
    if (!startedAt || !endedAt) return null
    const start = new Date(startedAt).getTime()
    const end = new Date(endedAt).getTime()
    const diffMins = Math.floor((end - start) / 60000)
    if (diffMins <= 0) return '<1m'

    const days = Math.floor(diffMins / 1440)
    const hours = Math.floor((diffMins % 1440) / 60)
    const mins = diffMins % 60

    if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`
    if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`
    return `${mins}m`
  }

  // Parse all chunks into segments, apply role filters, and sort. Search
  // results are derived separately so clicking one can restore this complete
  // list without clearing the query or its highlights.
  const visibleSegments = useMemo(() => {
    const parsed = chunks
      .flatMap(chunk => parseChunkContent(chunk.content, chunk.id, showTools))
      .filter(segment => segment.content.trim().length > 0)

    // Apply role filters — each chip controls its own segment type (additive)
    const filtered = parsed.filter(segment => {
      if (segment.role === 'tool_use') {
        if (!showTools) return false
        if (showBashOnly && segment.toolName !== 'Bash') return false
        return true
      }
      if (segment.role === 'tool_result') {
        if (!showTools) return false
        if (showBashOnly) return false
        return true
      }
      if (segment.role === 'user' && !showUser) return false
      if (segment.role === 'assistant' && !showAssistant) return false
      if (segment.role === 'thinking' && !showThinking) return false
      return true
    })

    const sorted = sortOrder === 'desc' ? [...filtered].reverse() : filtered

    return sorted
  }, [chunks, sortOrder, showUser, showAssistant, showThinking, showTools, showBashOnly, showCommandsOnly])

  const matchingSegments = useMemo(() => {
    if (searchTerms.length === 0) return visibleSegments
    return visibleSegments.filter(segment => matchesSearchTerms(
      [segment.content, segment.role, segment.toolName || ''].join('\n'),
      searchTerms
    ))
  }, [visibleSegments, searchTerms])

  const parsedContextOpen = searchContextTarget?.viewMode === 'parsed'
  const displayedSegments = parsedContextOpen ? visibleSegments : matchingSegments

  const [verifiedMention, setVerifiedMention] = useState<{ content: string; revision: string; valid: boolean; unavailable?: boolean } | null>(null)
  useEffect(() => {
    const params = new URLSearchParams(mentionSearch)
    const chunk = chunks.find(row => row.id === params.get('mention_chunk'))
    const revision = params.get('mention_revision') || ''
    if (!chunk || !/^[0-9a-f]{64}$/.test(revision)) { setVerifiedMention(null); return }
    let active = true
    const content = chunk.content
    if (!globalThis.crypto?.subtle) {
      setVerifiedMention({ content, revision, valid: false, unavailable: true })
      return
    }
    crypto.subtle.digest('SHA-256', new TextEncoder().encode(content)).then(bytes => {
      if (!active) return
      const hash = Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('')
      setVerifiedMention({ content, revision, valid: hash === revision })
    }).catch(() => { if (active) setVerifiedMention({ content, revision, valid: false }) })
    return () => { active = false }
  }, [mentionSearch, chunks])

  const mentionTarget = useMemo(() => {
    const params = new URLSearchParams(mentionSearch)
    const chunkId = params.get('mention_chunk')
    if (!chunkId || isLoading || session?.id !== id) return null
    const raw = params.get('mention_url') || ''
    const revision = params.get('mention_revision') || ''
    const offset = Number(params.get('mention_offset'))
    const chunk = chunks.find(row => row.id === chunkId)
    if (!chunk || !raw || !/^[0-9a-f]{64}$/.test(revision) || !Number.isInteger(offset) || offset < 0 || chunk.content.slice(offset, offset + raw.length) !== raw) {
      return { error: 'This stored passage has changed. Search for the URL again to get its current location.' }
    }
    if (verifiedMention?.content !== chunk.content || verifiedMention.revision !== revision) return { validating: true }
    if (verifiedMention.unavailable) return { error: 'This browser cannot verify the stored passage. Open Khef on localhost or HTTPS.' }
    if (!verifiedMention.valid) return { error: 'This stored passage has changed. Search for the URL again to get its current location.' }
    let cursor = 0
    for (const segment of parseChunkContent(chunk.content, chunk.id, true)) {
      const start = chunk.content.indexOf(segment.content, cursor)
      if (start < 0) continue
      cursor = start + segment.content.length
      if (offset >= start && offset + raw.length <= cursor) {
        return { key: segment.key, range: { start: offset - start, end: offset - start + raw.length,
          token: `${id}:${chunkId}:${offset}:${raw}` } }
      }
    }
    // Some historical chunks have no recognized role markers. Still show the
    // exact stored passage rather than silently navigating to the session top.
    return { content: chunk.content, range: { start: offset, end: offset + raw.length,
      token: `${id}:${chunkId}:${offset}:${raw}` } }
  }, [mentionSearch, chunks, id, session?.id, isLoading, verifiedMention])

  useEffect(() => {
    if (!mentionTarget?.key) return
    setViewMode('parsed')
    setSearchQuery('')
    setShowUser(true)
    setShowAssistant(true)
    setShowThinking(true)
    setShowTools(true)
    setShowCommandsOnly(false)
    setShowBashOnly(false)
    setSearchContextTarget({ viewMode: 'parsed', key: mentionTarget.key })
  }, [mentionTarget?.key, mentionTarget?.range?.token])

  useEffect(() => {
    if (speakingSegmentKey && (viewMode !== 'parsed' || !displayedSegments.some(segment => segment.key === speakingSegmentKey))) {
      tts.stop()
      setSpeakingSegmentKey(null)
    }
  }, [viewMode, displayedSegments, speakingSegmentKey, tts.stop])

  useEffect(() => {
    if (viewMode !== 'parsed' || !tts.isSupported) { setSpeechSelection(null); return }
    let frame = 0
    const observer = new MutationObserver(() => { speechSelectionMap.current = null })
    if (conversationRef.current) observer.observe(conversationRef.current, { childList: true, subtree: true, characterData: true,
      attributes: true, attributeFilter: ['data-tts-source-start', 'data-tts-source-end', 'data-tts-segment'] })
    const update = () => {
      // Keep keyboard activation available when focus moves to the action.
      if (document.activeElement?.matches('[data-tts-read-from]')) return
      const selection = window.getSelection()
      const range = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : null
      const segmentElement = range?.startContainer.parentElement?.closest<HTMLElement>('[data-tts-segment]')
      const key = segmentElement?.dataset.ttsSegment
      const root = segmentElement?.querySelector<HTMLElement>('[data-tts-content]')
      const segment = displayedSegments.find(segment => segment.key === key)
      if (!range || !root || !segment || !conversationRef.current?.contains(root)) { setSpeechSelection(null); return }
      const text = prepareSpeechText(segment.content)
      if (observer.takeRecords().length) speechSelectionMap.current = null
      let map = speechSelectionMap.current
      if (!map || map.root !== root || map.text !== text || map.original !== segment.content) {
        map = { root, text, original: segment.content, words: mapSpeechRanges(root, text, true, segment.content) }
        speechSelectionMap.current = map
      }
      const offset = speechStartForRange(root, range, text, map.words)
      setSpeechSelection(previous => offset === undefined ? null : previous && previous.key === key && previous.offset === offset && previous.text === text
        ? previous : { key: segment.key, offset, text })
    }
    const queue = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(update) }
    document.addEventListener('selectionchange', queue)
    document.addEventListener('focusout', queue)
    queue()
    return () => { cancelAnimationFrame(frame); observer.disconnect(); speechSelectionMap.current = null; document.removeEventListener('selectionchange', queue); document.removeEventListener('focusout', queue) }
  }, [viewMode, displayedSegments, tts.isSupported])

  const speechControls = (segment: ParsedSegment) => (
    <>
    <SpeechControls
      inline
      tts={{
        ...tts,
        isSpeaking: speakingSegmentKey === segment.key && tts.isSpeaking,
        isPaused: speakingSegmentKey === segment.key && tts.isPaused,
          error: speakingSegmentKey === segment.key ? tts.error : null,
      }}
      onRead={() => {
        setSpeakingSegmentKey(segment.key)
        tts.speak(segment.content)
      }}
    />
    {speechSelection?.key === segment.key && tts.isSupported && <button
      type="button" class={styles.readFromSelection} data-tts-read-from
      onMouseDown={event => { event.preventDefault(); event.stopPropagation() }}
      onClick={event => {
        event.stopPropagation()
        // A polling update must not reuse an offset into old segment content.
        if (speechSelection.text !== prepareSpeechText(segment.content)) { setSpeechSelection(null); return }
        setSpeakingSegmentKey(segment.key)
        tts.speakFrom(segment.content, '', 'markdown', speechSelection.offset)
        setSpeechSelection(null)
      }}
    >Read from here</button>}
    </>
  )

  if (isLoading) {
    return (
      <div class={styles.page}>
        <LoadingMessage stableKey={id} />
      </div>
    )
  }

  if (error || !session) {
    return (
      <div class={styles.page}>
        <div class={styles.error}>{error || 'Session not found'}</div>
      </div>
    )
  }

  const age = formatAge(session.started_at, session.ended_at)

  // Advisory "summarize before /compact" cue. In-page mirror of the
  // server-side session_context_threshold advisory (the authoritative,
  // cycle-aware bell/toast lives in the task runner). Kept deliberately
  // level-only here — context window high AND no current summary — so it can
  // never contradict the bell. The precise "fresh cycle after /compact" re-arm
  // is the evaluator's job; we don't re-derive chunk math client-side.
  const ADVISE_SUMMARIZE_TOKENS = 650000
  const showSummarizeAdvisory =
    session.context_window_tokens != null &&
    session.context_window_tokens >= ADVISE_SUMMARIZE_TOKENS &&
    !hasSummary &&
    !jobActive

  // Context-window usage chip, shown on the AI Summary bar (always visible,
  // collapsed or expanded). Moved here from the session metadata bar so the
  // summarize-decision signal sits next to the summary it informs. Null when
  // the session has no recorded context tokens.
  const contextUsageChip = (() => {
    if (session.context_window_tokens == null || session.context_window_tokens <= 0) return null
    const ctxTokens = session.context_window_tokens
    const maxTokens = getContextWindowSize(session.model)
    const pct = maxTokens ? Math.round((ctxTokens / maxTokens) * 100) : null
    const overThreshold = ctxTokens >= ADVISE_SUMMARIZE_TOKENS
    const contextLevel = getContextUsageLevel(ctxTokens)
    // Composition split: what part of the window a summary can see vs tool
    // results (stripped from session chunks) vs everything else (system prompt,
    // rules, knowledge). Chars → tokens at ~4 chars/token, so an estimate. The
    // counters cover everything since the last /compact, but Claude Code clears
    // old tool results from the window as it fills, so the raw estimate can
    // exceed the chip; when it does, scale both parts into the window and
    // report no remainder.
    // The baseline (first turn's usage after the last compaction) is measured,
    // not estimated, so it is never scaled; the char-based estimates share
    // whatever the window leaves after it. When the baseline is not measured
    // (null) the remainder is "system prompt and other" as before.
    const proseChars = session.context_prose_chars ?? 0
    const toolChars = session.context_tool_result_chars ?? 0
    const baselineTok = session.context_baseline_tokens != null && session.context_baseline_tokens > 0
      ? Math.min(session.context_baseline_tokens, ctxTokens)
      : null
    const composition = proseChars + toolChars > 0 || baselineTok != null
      ? (() => {
          let proseTok = Math.round(proseChars / 4)
          let toolTok = Math.round(toolChars / 4)
          const room = ctxTokens - (baselineTok ?? 0)
          const est = proseTok + toolTok
          let otherTok = 0
          if (est > room) {
            proseTok = est > 0 ? Math.round((proseTok / est) * room) : 0
            toolTok = Math.max(0, room - proseTok)
          } else {
            otherTok = room - est
          }
          const pctOf = (n: number) => `${Math.round((n / ctxTokens) * 100)}%`
          return { baselineTok, proseTok, toolTok, otherTok, pctOf }
        })()
      : null
    // The native title lives on the bar+numbers span only, so hovering the
    // info icon shows just its popover and not a second tooltip on top.
    return (
      <span
        class={clsx(
          styles.contextUsage,
          contextLevel === 'warning' && styles.contextUsageWarning,
          contextLevel === 'critical' && styles.contextUsageCritical,
        )}
        data-testid="session-page--context-usage"
        data-context-level={contextLevel}
      >
        <span
          class={styles.contextReading}
          title={`Context: ${formatTokenCount(ctxTokens)}${maxTokens ? ` / ${formatTokenCount(maxTokens)}` : ''} tokens (last turn)${overThreshold ? ` — past the ${formatTokenCount(ADVISE_SUMMARIZE_TOKENS)} summarize threshold` : ''}`}
        >
          {maxTokens && (
            <span class={styles.contextBar}>
              <span class={styles.contextFill} style={{ width: `${Math.min(pct!, 100)}%` }} />
            </span>
          )}
          <span>{formatTokenCount(ctxTokens)}{maxTokens ? `/${formatTokenCount(maxTokens)}` : ''}</span>
          {pct != null && <span class={styles.contextPct}>({pct}%)</span>}
        </span>
        {composition && (
          <span class={styles.contextInfo}>
            <InfoPopover label="What fills the context window" testId="session-page--context-composition">
              <div class={styles.compositionTitle}>
                <span>Context window</span>
                <span class={styles.compositionTotal}>{formatTokenCount(ctxTokens)}</span>
              </div>
              <div class={styles.compositionBar} aria-hidden="true">
                {composition.baselineTok != null && (
                  <span class={`${styles.compositionSeg} ${styles.segBaseline}`} style={{ width: composition.pctOf(composition.baselineTok) }} />
                )}
                <span class={`${styles.compositionSeg} ${styles.segProse}`} style={{ width: composition.pctOf(composition.proseTok) }} />
                <span class={`${styles.compositionSeg} ${styles.segTool}`} style={{ width: composition.pctOf(composition.toolTok) }} />
                <span class={`${styles.compositionSeg} ${styles.segOther}`} style={{ width: composition.pctOf(composition.otherTok) }} />
              </div>
              <div class={styles.compositionRows}>
                <div class={styles.compositionRow}>
                  <span class={`${styles.compositionDot} ${styles.segBaseline}`} />
                  <span class={styles.compositionLabel}>System prompt, rules, tools</span>
                  {composition.baselineTok != null
                    ? <span class={styles.compositionValue}>{formatTokenCount(composition.baselineTok)} <span class={styles.compositionPct}>{composition.pctOf(composition.baselineTok)}</span></span>
                    : <span class={`${styles.compositionValue} ${styles.compositionUnmeasured}`}>not measured</span>}
                </div>
                <div class={styles.compositionRow}>
                  <span class={`${styles.compositionDot} ${styles.segProse}`} />
                  <span class={styles.compositionLabel}>Summarizable text</span>
                  <span class={styles.compositionValue}>~{formatTokenCount(composition.proseTok)} <span class={styles.compositionPct}>{composition.pctOf(composition.proseTok)}</span></span>
                </div>
                <div class={styles.compositionRow}>
                  <span class={`${styles.compositionDot} ${styles.segTool}`} />
                  <span class={styles.compositionLabel}>Tool results</span>
                  <span class={styles.compositionValue}>~{formatTokenCount(composition.toolTok)} <span class={styles.compositionPct}>{composition.pctOf(composition.toolTok)}</span></span>
                </div>
                <div class={styles.compositionRow}>
                  <span class={`${styles.compositionDot} ${styles.segOther}`} />
                  <span class={styles.compositionLabel}>{composition.baselineTok != null ? 'Cleared or unaccounted' : 'System prompt and other'}</span>
                  <span class={styles.compositionValue}>~{formatTokenCount(composition.otherTok)} <span class={styles.compositionPct}>{composition.pctOf(composition.otherTok)}</span></span>
                </div>
              </div>
              <div class={styles.compositionNote}>
                {composition.baselineTok != null
                  ? 'Baseline is the first turn\u2019s usage after the last compaction, measured. Text and tool results are estimated at 4 chars per token. Summaries see messages, thinking, and tool calls; tool results are dropped.'
                  : 'Summaries see messages, thinking, and tool calls. Tool results are dropped. Estimated at 4 chars per token. Baseline appears after the next sync.'}
              </div>
            </InfoPopover>
          </span>
        )}
      </span>
    )
  })()

  // Batch projection for the summarize controls (from the summary endpoint).
  // newBatches = estimated LLM calls a "New Summary" would run; totalBatches =
  // calls a full summarize would run. Estimate only. Undefined until the
  // summary fetch resolves (or when the endpoint 404s for no summary/job).
  const batchProjection = summaryData?.batches
  const estNewBatches = batchProjection?.new ?? null
  const estTotalBatches = batchProjection?.total ?? null

  // Prefer the exact plan count over the arithmetic estimate. The estimate
  // divides chars by chunk_size; the real run packs greedily on \n\n and never
  // splits a segment, so it needs >= that many batches (nadia: 745,410 chars →
  // estimate 15, actual 16). Fall back to the estimate only while the plan is
  // in flight or if it failed.
  // Only read plans stamped with the current session — a response that lands
  // after navigation belongs to the previous session and must not paint here.
  const planFor = (mode: 'full' | 'incremental'): KdagJobPlan | 'empty' | null => {
    if (!session || summaryPlan.session_id !== session.id) return null
    return summaryPlan[mode] ?? null
  }
  const planBatches = (mode: 'full' | 'incremental'): number | null => {
    const plan = planFor(mode)
    if (plan === 'empty') return 0 // authoritative: nothing to summarize
    const mr = plan?.map_reduce
    return mr ? mr.batch_count : null
  }
  const planCalls = (mode: 'full' | 'incremental'): number | null => {
    const plan = planFor(mode)
    if (plan === 'empty' || !plan) return null
    return plan.map_reduce ? plan.map_reduce.llm_calls : null
  }
  const newBatches = planBatches('incremental') ?? estNewBatches
  const totalBatches = planBatches('full') ?? estTotalBatches
  // True when the displayed number came from the plan (exact) rather than the
  // arithmetic estimate — drives the "~" prefix and tooltip wording. 'empty'
  // counts as exact: the endpoint authoritatively said zero.
  const newIsExact = planBatches('incremental') != null
  const totalIsExact = planBatches('full') != null
  // An unexpected preflight failure for the mode the control would run — keeps
  // Confirm disabled rather than letting the user launch a doomed request.
  const newPlanError = planError.incremental ?? null
  const modalPlanError = planError[summarizeModalMode] ?? null

  const sessionTitle = session.name || (session.started_at
    ? (() => {
        const d = new Date(session.started_at!)
        const pad = (n: number) => String(n).padStart(2, '0')
        return `session-started-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${String(d.getFullYear()).slice(2)}-${pad(d.getHours())}-${pad(d.getMinutes())}`
      })()
    : `session-${session.id.slice(0, 8)}`)

  return (
    <div class={clsx(styles.page, viewMode === 'terminal' && styles.pageWide)}>
      <div class={styles.stickyTop}>
      <header class={styles.header}>
        <div class={styles.backRow}>
          {session.project && (
            <span class={styles.breadcrumb}>
              <Link href={`/projects/${session.project.id}`} class={styles.projectLabel}>
                {session.project.display_name || session.project.name || session.project.handle}
              </Link>
              <span class={styles.breadcrumbSep}>/</span>
              <Link href={`/sessions?project=${session.project.handle || session.project.id}`} class={styles.projectLabel}>
                Sessions
              </Link>
            </span>
          )}
        </div>
        <div class={styles.titleSection}>
          <h1 class={styles.title}>
            {isActive && <span class={styles.statusDot} title="Active session" />}
            {session.assistant && (
              <AssistantBadge
                handle={session.assistant.handle}
                name={session.assistant.name}
                size="sm"
              />
            )}
            {session.nickname ? <span class={styles.nickname}>{session.nickname}</span> : sessionTitle}
          </h1>
          <SessionModelLabel className={styles.sessionModelLabel} model={session.current_model} effort={session.reasoning_effort} />
          {/* Meta row: description (left) + actions (right) */}
          <div class={styles.metaRow}>
            {editingLabel ? (
              <input
                ref={labelInputRef}
                type="text"
                class={styles.sessionSummaryInput}
                value={labelDraft}
                onInput={(e) => setLabelDraft((e.target as HTMLInputElement).value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleLabelSave()
                  else if (e.key === 'Escape') handleLabelCancel()
                }}
                onBlur={handleLabelSave}
                placeholder="Add a short summary..."
              />
            ) : (
              <p class={styles.sessionSummaryLabel} onClick={handleLabelEdit} title="Click to edit summary">
                {session.summary || <span class={styles.sessionSummaryPlaceholder}>Add summary...</span>}
                <Pencil size={12} class={styles.sessionSummaryEditIcon} />
              </p>
            )}
            <span class={styles.metaDivider} />
            {session.resumable && (() => {
              const resumeCmd = session.assistant?.handle === 'codex-cli'
                ? `codex resume ${session.id}`
                : `claude --resume ${session.id}`
              return (
                <button
                  class={styles.resumableBadge}
                  onClick={() => {
                    navigator.clipboard.writeText(resumeCmd)
                    showToast('Resume command copied')
                  }}
                  title={`Resumable — click to copy: ${resumeCmd}`}
                >
                  <Play size={10} />
                  Resumable
                </button>
              )
            })()}
            <button
              class={styles.summarizeButton}
              onClick={handleDescribe}
              disabled={describeLoading}
              title="Generate a short description for this session"
            >
              {describeLoading
                ? <Loader size={14} class={styles.spinning} />
                : <Sparkles size={14} />}
              {describeLoading ? 'Describing...' : 'Describe'}
            </button>
            <Link
              href={`/sessions/${id}/summaries`}
              class={styles.summarizeButton}
              title="View compactions and archived summaries for this session"
              data-testid="session-page--summaries-link"
            >
              <Archive size={14} />
              Summaries
            </Link>
            {isActive && (
              <button
                class={styles.terminateButton}
                onClick={handleTerminate}
                disabled={isTerminating}
                title="Terminate this active session (SIGTERM)"
              >
                <Square size={12} />
                {isTerminating ? 'Terminating...' : 'Terminate'}
              </button>
            )}
            <button
              class={styles.deleteButton}
              onClick={() => setShowDeleteConfirm(true)}
              title="Delete session"
            >
              <Trash2 size={14} />
            </button>
          </div>
          {identity && (
            <div class={styles.identityStrip} data-testid="session-page--identity-strip">
              <span class={styles.identityLabel}>Identity</span>
              <strong>{identity.name}</strong>
              <span class={styles.identityMeta}>
                {identity.members.length} session{identity.members.length === 1 ? '' : 's'}
              </span>
              {identityCurrentHolder && (
                <Link
                  href={`/sessions/${identityCurrentHolder.session_id}`}
                  class={styles.identityLink}
                  title="Open current holder"
                >
                  current {identityCurrentHolder.nickname || identityCurrentHolder.session_id.slice(0, 8)}
                </Link>
              )}
            </div>
          )}
        </div>
      </header>

      <SessionToolbar
        class={styles.toolbar}
        searchQuery={searchQuery}
        onSearchChange={handleSearchChange}
        searchResultCount={searchTerms.length > 0
          ? (viewMode === 'raw' ? rawSearchEntries.length : matchingSegments.length)
          : undefined}
        searchLoading={rawSearchPending}
        viewMode={viewMode}
        onViewModeChange={handleViewModeChange}
        showTerminalToggle={true}
        showUser={showUser}
        onShowUserChange={setShowUser}
        showAssistant={showAssistant}
        onShowAssistantChange={setShowAssistant}
        showThinking={showThinking}
        onShowThinkingChange={setShowThinking}
        showTools={showTools}
        onShowToolsChange={setShowTools}
        showCommandsOnly={showCommandsOnly}
        onShowCommandsOnlyChange={setShowCommandsOnly}
        showBashOnly={showBashOnly}
        onShowBashOnlyChange={setShowBashOnly}
        onExpandToggle={(exp) => { setAllExpanded(exp); setToggledBlocks(new Set()) }}
        sortOrder={sortOrder}
        onSortChange={setSortOrder}
        onRefresh={refreshSession}
        sessionId={session.id}
        onCopySessionId={() => showToast('Session id copied')}
        filePath={rawFilePath || session.file_path || undefined}
        statsSlot={
          <>
            {session.pid != null && (
              <span
                class={styles.metaItem}
                title={`Process ID ${session.pid}${liveMemory?.memory_human ? ` · ${liveMemory.memory_human} phys_footprint` : ''} — click to copy PID`}
                onClick={() => {
                  navigator.clipboard.writeText(String(session.pid))
                  showToast(`Copied PID ${session.pid}`)
                }}
                style={{ cursor: 'pointer' }}
              >
                PID {session.pid}
                {liveMemory?.memory_human && (
                  <span class={styles.pidMemory}>{liveMemory.memory_human}</span>
                )}
              </span>
            )}
            {session.message_count && (
              <span class={styles.metaItem}>
                <FileText size={14} />
                {session.message_count} msgs
              </span>
            )}
            {age && (
              <span class={styles.metaItem} title="Session age — span from its first message to its last (calendar time, including idle gaps and /compact resets). Not active working time.">
                <Clock size={14} />
                {age} old
              </span>
            )}
            {showSummarizeAdvisory && (
              <span
                class={styles.summarizeAdvisory}
                title="Context window is high and there's no summary yet. Summarize now to capture the live context before /compact discards it."
              >
                <AlertTriangle size={12} />
                Summarize before /compact
              </span>
            )}
          </>
        }
      />
      {searchContextTarget?.viewMode === viewMode && (
        <div class={styles.searchContextBar}>
          <span>Viewing a match in transcript context</span>
          <button type="button" onClick={() => setSearchContextTarget(null)}>Back to matches</button>
        </div>
      )}
      </div>

      {/* AI Summary panel — rendered outside stickyTop so a long summary
          doesn't make the sticky region taller than the viewport and trap the
          page scroll. The header bar always shows (even before a summary
          exists) and hosts all summary controls — context-usage chip, create
          and recovery actions, snapshot picker, and the actions toolbar — in
          both collapsed and expanded states. Only the summary body (markdown
          or editor) is gated on expansion. */}
      <div class={styles.summaryPanel}>
          <div
            class={styles.summaryPanelHeader}
            onClick={hasSummary ? () => setSummaryExpanded(v => !v) : undefined}
            title={hasSummary ? (summaryExpanded ? 'Hide summary' : 'View summary') : undefined}
          >
            {hasSummary ? (
              <button
                class={styles.summaryCollapseToggle}
                onClick={(e) => { e.stopPropagation(); setSummaryExpanded(v => !v) }}
                aria-expanded={summaryExpanded}
              >
                {summaryExpanded ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
                <Sparkles size={14} />
                <span>AI Summary</span>
              </button>
            ) : (
              <span class={styles.summaryCollapseToggle} style={{ cursor: 'default' }}>
                <Sparkles size={14} />
                <span>AI Summary</span>
                <span class={styles.summaryEmptyHint}>No summary yet</span>
              </span>
            )}
            {hasSummary && displayedAssistant && (
              <span class={styles.assistantBadge}>{displayedAssistant}</span>
            )}
            {hasSummary && snapshotsList.length > 1 && (
              <select
                class={styles.snapshotSelect}
                value={viewingSnapshotId || summaryData?.summary?.id || ''}
                onClick={(e) => e.stopPropagation()}
                onChange={(e) => handleSnapshotChange((e.target as HTMLSelectElement).value)}
              >
                {snapshotsList.map((snap, i) => {
                  const num = snapshotsList.length - i
                  const isCurrent = snap.id === summaryData?.summary?.id
                  return (
                    <option key={snap.id} value={snap.id}>
                      #{num} — {snap.assistant_handle}{isCurrent ? ' (current)' : ''}
                    </option>
                  )
                })}
              </select>
            )}
            {hasSummary && summaryData?.summary?.updated_at && !isViewingOldSnapshot && (
              <span class={styles.summaryDate}>
                {new Date(summaryData.summary.updated_at).toLocaleString(undefined, {
                  month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
                })}
              </span>
            )}
            {hasSummary && (
            <div class={styles.summaryActions} onClick={(e) => e.stopPropagation()}>
              {summaryEditing && !isViewingOldSnapshot && (
                <div class={styles.summaryModeToggle} role="group" aria-label="Summary view">
                  <button
                    class={`${styles.summaryToggleBtn} ${summaryMode === 'edit' ? styles.summaryToggleBtnActive : ''}`}
                    onClick={() => setSummaryMode('edit')}
                    type="button"
                  >
                    Edit
                  </button>
                  <button
                    class={`${styles.summaryToggleBtn} ${summaryMode === 'preview' ? styles.summaryToggleBtnActive : ''}`}
                    onClick={() => setSummaryMode('preview')}
                    type="button"
                  >
                    Preview
                  </button>
                </div>
              )}
              {summaryEditing && !isViewingOldSnapshot ? (
                <>
                  <button
                    class={styles.summaryActionBtn}
                    onClick={handleSummaryCancel}
                    title="Cancel editing"
                  >
                    <X size={12} />
                  </button>
                  <button
                    class={`${styles.summaryActionBtn} ${styles.summaryActionSave}`}
                    onClick={handleSummarySave}
                    disabled={summarySaving}
                    title="Save changes (Cmd+S)"
                  >
                    {summarySaving ? <Loader size={12} class={styles.spinning} /> : <Check size={12} />}
                  </button>
                </>
              ) : !isViewingOldSnapshot ? (
                <button
                  class={styles.summaryActionBtn}
                  onClick={handleSummaryEdit}
                  title="Edit summary"
                >
                  <Pencil size={12} />
                </button>
              ) : null}
              {displayedSnapshotId && (
                <CopyButton text={displayedSnapshotId} size={12} title="Copy snapshot UUID" />
              )}
              {displayedSnapshotId && !summaryEditing && (
                <button
                  class={styles.summaryActionBtn}
                  onClick={() => setSnapshotDeleteConfirm(displayedSnapshotId)}
                  disabled={deletingSummary}
                  title={isViewingOldSnapshot ? 'Delete this snapshot' : 'Delete current snapshot'}
                  data-testid="session-summary--delete-snapshot"
                >
                  <Trash2 size={12} />
                </button>
              )}
              {snapshotsList.length > 1 && !summaryEditing && (
                <button
                  class={styles.summaryActionBtn}
                  onClick={() => setShowDeleteAllSummariesConfirm(true)}
                  disabled={deletingSummary}
                  title="Delete all summaries for this session"
                  data-testid="session-summary--delete-all"
                >
                  <Trash2 size={12} />
                  <span style={{ fontSize: '11px', marginLeft: '3px' }}>All</span>
                </button>
              )}
              <div class={styles.summaryCopyMenu}>
                <button class={styles.summaryCopyBtn} title="Copy as...">
                  <Copy size={12} />
                  Copy
                </button>
                <div class={styles.summaryCopyOptions}>
                  <button class={styles.summaryCopyOption} onClick={handleCopyMarkdown}>
                    {copiedMarkdown ? <Check size={14} /> : <FileText size={14} />}
                    {copiedMarkdown ? 'Copied' : 'Markdown'}
                  </button>
                  <button class={styles.summaryCopyOption} onClick={handleCopySlack}>
                    {copiedSlack ? <Check size={14} /> : <MessageSquareText size={14} />}
                    {copiedSlack ? 'Copied' : 'Slack'}
                  </button>
                  {snapshotsList.length > 1 && (
                    <button class={styles.summaryCopyOption} onClick={handleCopyAll}>
                      {copiedAll ? <Check size={14} /> : <Copy size={14} />}
                      {copiedAll ? 'Copied' : 'All Summaries'}
                    </button>
                  )}
                </div>
              </div>
            </div>
            )}
            {/* Right cluster: create/recovery/status controls (moved off the
                header) plus the always-visible context chip. margin-left:auto
                floats it to the far right of the bar in every state, collapsed
                or expanded. */}
            <div class={styles.summaryHeaderRight} onClick={(e) => e.stopPropagation()}>
                {summaryData?.summary?.id && ['claude-code', 'codex-cli'].includes(session.assistant.handle) && (
                  <CompactSummaryButton
                    sessionId={session.id}
                    snapshotId={summaryData.summary.id}
                    disabled={jobActive || summaryEditing || deletingSummary || isViewingOldSnapshot}
                  />
                )}
              {jobActive && (
                <span class={styles.summaryStatus}>
                  <Loader size={12} class={styles.spinning} />
                  {stepProgress && stepProgress.total > 1
                    ? `Summarizing... (${stepProgress.completed}/${stepProgress.total})`
                    : 'Summarizing...'}
                </span>
              )}
              {!jobActive && jobFailed && (
                <>
                  <button
                    class={styles.summaryRetry}
                    onClick={handleRetryFailed}
                    disabled={summaryLoading}
                    title={summaryData?.job?.error || 'Resume the failed job from completed batches (same transcript)'}
                  >
                    {summaryLoading ? <Loader size={12} class={styles.spinning} /> : <AlertTriangle size={12} />}
                    Retry
                  </button>
                  <button
                    class={styles.summaryBarSummarize}
                    onClick={() => handleSummarize('full')}
                    disabled={summaryLoading || backendsLoading}
                    title="Discard the failed job and start a new summary on the current transcript"
                  >
                    <Sparkles size={12} />
                    Start fresh
                  </button>
                </>
              )}
              {!hasSummary && !jobActive && !jobFailed && (
                <button
                  class={styles.summaryBarSummarize}
                  onClick={() => {
                    setSummarizeModalMode('full')
                    setShowSummarizeModal(true)
                    if (session) void fetchPlan(session.id, 'full')
                  }}
                  disabled={summaryLoading || backendsLoading}
                  title="Generate an AI summary of this session"
                >
                  {summaryLoading ? <Loader size={12} class={styles.spinning} /> : <Sparkles size={12} />}
                  Summarize
                </button>
              )}
              {hasSummary && !jobActive && !jobFailed && (
                <button
                  class={styles.summaryBarSummarize}
                  onClick={() => {
                    setSummarizeModalMode('incremental')
                    setShowSummarizeModal(true)
                    // Preflight: the badge may be stale (chunks grow while the
                    // page sits open, and the plan is deliberately off the 10s
                    // poll). Refetch so the modal shows the count that will
                    // actually run, and gate Confirm until it resolves.
                    if (session) void fetchPlan(session.id, 'incremental')
                  }}
                  disabled={summaryLoading || newBatches === 0 || !!newPlanError}
                  title={newPlanError
                    ? `Preflight failed: ${newPlanError}`
                    : newBatches === 0
                      ? 'No new session content since the last summary'
                      : `Generate a new summary that folds in session content since the last one${newBatches != null
                          ? ` (${newIsExact ? '' : '~'}${newBatches} batch${newBatches === 1 ? '' : 'es'}${
                              newIsExact && planCalls('incremental') != null ? `, ${planCalls('incremental')} LLM calls` : ''
                            })`
                          : ''}`}
                >
                  <Sparkles size={12} />
                  New Summary
                  {newBatches != null && newBatches > 0 && (
                    <span
                      class={styles.summaryBatchBadge}
                      data-testid="session-page--summary-batch-badge"
                      data-exact={newIsExact ? 'true' : 'false'}
                    >
                      {newBatches}
                    </span>
                  )}
                </button>
              )}
              {summaryData?.job?.id && (
                <a
                  class={styles.summaryJobLink}
                  href={`/kdag/jobs/${summaryData.job.id}`}
                  onClick={(event) => {
                    event.preventDefault()
                    setLocation(`/kdag/jobs/${summaryData.job!.id}`)
                  }}
                  title={jobActive ? 'Open the running summary job' : 'Open the latest summary job'}
                  data-testid="session-page--summary-job-link"
                >
                  <ExternalLink size={12} />
                  {jobActive ? 'Running job' : 'Latest job'}
                </a>
              )}
              {contextUsageChip}
            </div>
          </div>
          {summaryExpanded && hasSummary && (
            summaryEditing && !isViewingOldSnapshot && summaryMode === 'edit' ? (
              <div class={styles.summaryEditor}>
                <CodeEditor
                  value={summaryDraft}
                  onChange={setSummaryDraft}
                  language="markdown"
                  onSave={handleSummarySave}
                  lineWrapping
                  autoFocus
                />
              </div>
            ) : (
              <div
                class={styles.summaryMarkdown}
                dangerouslySetInnerHTML={{ __html: summaryEditing && !isViewingOldSnapshot ? renderedSummaryDraft : displayedContent }}
              />
            )
          )}
        </div>

      {/* Context budget: explains the measured baseline (the window before any
          work in the current cycle) by sizing every input khef can see. */}
      <ContextBudgetPanel
        reloadKey={session.id}
        load={() => getSessionContextBudget(session.id).then((r) => ({ budget: r.budget }))}
        contextWindowTokens={session.context_window_tokens ?? null}
      />

      {viewMode === 'parsed' && <div class={styles.readingLanguageBar}><SpeechLanguageSelect tts={tts} /><SpeechRateSelect tts={tts} /></div>}
      <div class={styles.conversation} ref={conversationRef}>
        {mentionTarget?.validating && <p role="status">Locating stored URL mention…</p>}
        {mentionTarget?.error && <p role="status">{mentionTarget.error}</p>}
        {mentionTarget?.content && mentionTarget.range && <div class={styles.segmentContent}>
          <ExactMentionText content={mentionTarget.content} mention={mentionTarget.range} />
        </div>}
        {/* Keep the live PTY mounted across view switches so toggling to
            Parsed or Raw does not tear down the websocket. We hide via CSS
            instead of unmounting; the existing ResizeObserver re-fits xterm
            when the host element regains layout. */}
        {session?.id && (
          <div class={viewMode === 'terminal' ? styles.terminalShell : styles.terminalShellHidden}>
            <SessionTerminal
              sessionId={session.id}
              filePath={session.file_path}
            />
          </div>
        )}
        {viewMode === 'terminal' ? null : viewMode === 'parsed' ? (
          searchTerms.length > 0 && matchingSegments.length === 0 ? (
            <div class={styles.noSearchResults}>No visible messages match all search terms.</div>
          ) : (
          <VirtualList
            items={displayedSegments}
            containerRef={conversationRef}
            estimateHeight={120}
            identity={`${id}-parsed-${parsedContextOpen ? 'context' : 'matches'}`}
            getItemKey={(segment) => segment.key}
            scrollToKey={parsedContextOpen ? searchContextTarget?.key : null}
            renderItem={(segment) => {
              if (segment.role === 'tool_use') {
                const isCommand = segment.toolName === 'Bash'
                return (
                  <div
                    data-tts-segment={segment.key}
                    class={clsx(
                      styles.toolBlock,
                      searchTerms.length > 0 && !parsedContextOpen && styles.searchResultClickable,
                      parsedContextOpen && searchContextTarget?.key === segment.key && styles.searchContextTarget,
                    )}
                    onClick={searchTerms.length > 0 && !parsedContextOpen
                      ? () => setSearchContextTarget({ viewMode: 'parsed', key: segment.key })
                      : undefined}
                    onContextMenu={(e: MouseEvent) => {
                      e.preventDefault()
                      setContextMenu({ chunkId: segment.chunkId, text: segment.content, position: { x: e.clientX, y: e.clientY } })
                    }}
                  >
                    <div
                      class={clsx(styles.toolHeader, isCommand && styles.toolHeaderCommand)}
                      style={{ cursor: 'default' }}
                    >
                      <Code size={12} />
                      <span>Tool: {segment.toolName || 'unknown'}</span>
                    </div>
                    <pre class={styles.toolBody}>
                      {mentionTarget?.key === segment.key && mentionTarget.range
                        ? <ExactMentionText content={segment.content} mention={mentionTarget.range} />
                        : searchTerms.length > 0
                        ? highlightedSearchText(parsedContextOpen ? segment.content : searchExcerpt(segment.content, searchTerms), searchTerms)
                        : segment.content}
                    </pre>
                  </div>
                )
              }
              if (segment.role === 'tool_result') {
                return (
                  <div
                    class={clsx(
                      styles.toolBlock,
                      searchTerms.length > 0 && !parsedContextOpen && styles.searchResultClickable,
                      parsedContextOpen && searchContextTarget?.key === segment.key && styles.searchContextTarget,
                    )}
                    onClick={searchTerms.length > 0 && !parsedContextOpen
                      ? () => setSearchContextTarget({ viewMode: 'parsed', key: segment.key })
                      : undefined}
                    onContextMenu={(e: MouseEvent) => {
                      e.preventDefault()
                      setContextMenu({ chunkId: segment.chunkId, text: segment.content, position: { x: e.clientX, y: e.clientY } })
                    }}
                  >
                    <div class={styles.toolHeader} style={{ cursor: 'default' }}>
                      <Code size={12} />
                      <span>Tool Result: {segment.toolName || 'unknown'}</span>
                    </div>
                    <pre class={styles.toolBody}>
                      {mentionTarget?.key === segment.key && mentionTarget.range
                        ? <ExactMentionText content={segment.content} mention={mentionTarget.range} />
                        : searchTerms.length > 0
                        ? highlightedSearchText(parsedContextOpen ? segment.content : searchExcerpt(segment.content, searchTerms), searchTerms)
                        : segment.content}
                    </pre>
                  </div>
                )
              }
              return (
                  <div
                    data-tts-segment={segment.key}
                    class={clsx(
                      styles.segment,
                    styles[segment.role],
                    searchTerms.length > 0 && !parsedContextOpen && styles.searchResultClickable,
                    parsedContextOpen && searchContextTarget?.key === segment.key && styles.searchContextTarget,
                  )}
                  onClick={searchTerms.length > 0 && !parsedContextOpen
                      ? () => { if (window.getSelection()?.isCollapsed !== false) setSearchContextTarget({ viewMode: 'parsed', key: segment.key }) }
                    : undefined}
                  onContextMenu={(e: MouseEvent) => {
                    e.preventDefault()
                    setContextMenu({ chunkId: segment.chunkId, text: segment.content, position: { x: e.clientX, y: e.clientY } })
                  }}
                >
                  <div class={styles.segmentHeader}>
                    {segment.role === 'user' ? (
                      <>
                        <User size={14} />
                        <span>User</span>
                      </>
                    ) : segment.role === 'thinking' ? (
                      <>
                        <Bot size={14} />
                        <span>Thinking</span>
                      </>
                    ) : (
                      <>
                        <Bot size={14} />
                        <span>Assistant</span>
                      </>
                    )}
                    {speechControls(segment)}
                  </div>
                    <div data-tts-content>
                    {searchTerms.length > 0 ? (
                    <div class={`${styles.segmentContent} ${styles.searchExcerpt}`}>
                        {speechSearchText(segment.content, searchTerms, parsedContextOpen)}
                    </div>
                  ) : <ParsedMarkdown key={mentionTarget?.key === segment.key ? mentionTarget.range?.token : segment.key} content={segment.content}
                      mention={mentionTarget?.key === segment.key ? mentionTarget.range : undefined} />}
                    </div>
                </div>
              )
            }}
          />
          )
        ) : rawLoading || rawSearchPending ? (
          <LoadingMessage stableKey={id} />
        ) : rawError ? (
          <div class={styles.rawError}>
            <div class={styles.rawErrorTitle}>Raw transcript unavailable</div>
            <div class={styles.rawErrorText}>{rawError}</div>
            <div class={styles.rawErrorHint}>Try the Parsed view to see cached message chunks.</div>
          </div>
        ) : (
          <>
          {rawSource === 'backup' && (
            <ArchiveBadge class={styles.archiveBadge} />
          )}
          {searchTerms.length > 0 && filteredRawEntries.length === 0 && (
            <div class={styles.noSearchResults}>No visible raw entries match all search terms.</div>
          )}
          {searchTerms.length === 0 && sortOrder === 'asc' && !rawLoadedAll && (
            <button class={styles.loadMoreButton} onClick={loadMoreRaw} disabled={rawLoadingMore}>
              {rawLoadingMore ? 'Loading...' : `Load older entries (${rawEntries.length} of ${rawTotalCount})`}
            </button>
          )}
          <VirtualList
            items={filteredRawEntries}
            containerRef={conversationRef}
            estimateHeight={80}
            identity={`${id}-raw-${rawContextOpen ? 'context' : 'matches'}`}
            getItemKey={(entry) => rawEntryKey(entry)}
            scrollToKey={rawContextOpen ? searchContextTarget?.key : null}
            renderItem={(entry, i) => {
              const blocks: SessionContentBlock[] = typeof entry.message?.content === 'string'
                ? [{ type: 'text', text: entry.message.content }]
                : (entry.message?.content || [])

              if (searchTerms.length > 0 && !rawContextOpen) {
                const resultText = searchExcerpt(rawEntrySearchText(entry, showThinking, showTools), searchTerms)
                return (
                  <div
                    class={clsx(styles.segment, styles[entry.type] || '', styles.searchResultClickable)}
                    onClick={() => void openRawResultContext(entry)}
                  >
                    <div class={styles.segmentHeader}>
                      {entry.type === 'user' ? <><User size={14} /> <span>User</span></> : <><Bot size={14} /> <span>Assistant</span></>}
                      {entry.message?.model && <span class={styles.modelBadge}>{entry.message.model}</span>}
                    </div>
                    <div class={`${styles.segmentContent} ${styles.searchExcerpt}`}>
                      {highlightedSearchText(resultText, searchTerms)}
                    </div>
                  </div>
                )
              }

              return (
                <div class={clsx(
                  styles.segment,
                  styles[entry.type] || '',
                  rawContextOpen && searchContextTarget?.key === rawEntryKey(entry) && styles.searchContextTarget,
                )}>
                  <div class={styles.segmentHeader}>
                    {entry.type === 'user' ? <><User size={14} /> <span>User</span></> : <><Bot size={14} /> <span>Assistant</span></>}
                    {entry.message?.model && <span class={styles.modelBadge}>{entry.message.model}</span>}
                  </div>
                  {blocks.map((block, bi) => {
                    const blockKey = `${i}-${bi}`

                    if (block.type === 'text' && block.text) {
                      return (
                        <div key={blockKey} class={styles.segmentContent}>
                          {searchTerms.length > 0 ? highlightedSearchText(block.text, searchTerms) : block.text}
                        </div>
                      )
                    }

                    if (block.type === 'thinking' && block.thinking) {
                      if (!showThinking) return null
                      return (
                        <div key={blockKey} class={`${styles.segment} ${styles.thinking}`} style={{ marginTop: '4px' }}>
                          <div class={styles.segmentHeader}><Bot size={12} /> <span>Thinking</span></div>
                          <div class={styles.segmentContent}>
                            {searchTerms.length > 0 ? highlightedSearchText(block.thinking, searchTerms) : block.thinking}
                          </div>
                        </div>
                      )
                    }

                    if (block.type === 'tool_use') {
                      if (!showTools) return null
                      const isCommand = block.name === 'Bash' || !!(block.input?.command)
                      const isExpanded = allExpanded !== null
                        ? allExpanded
                        : isCommand ? !toggledBlocks.has(blockKey) : toggledBlocks.has(blockKey)
                      return (
                        <div key={blockKey} class={styles.toolBlock}>
                          <button
                            class={clsx(styles.toolHeader, isCommand && styles.toolHeaderCommand)}
                            onClick={() => { setAllExpanded(null); setToggledBlocks(prev => {
                              const next = new Set(prev)
                              next.has(blockKey) ? next.delete(blockKey) : next.add(blockKey)
                              return next
                            }) }}
                          >
                            <ChevronRight size={12} class={clsx(styles.toolChevron, isExpanded && styles.toolChevronOpen)} />
                            <Code size={12} />
                            <span>Tool: {block.name || 'unknown'}</span>
                          </button>
                          {isExpanded && (
                            <pre class={styles.toolBody}>
                              {searchTerms.length > 0
                                ? highlightedSearchText(block.input ? JSON.stringify(block.input, null, 2) : '(no input)', searchTerms)
                                : block.input ? JSON.stringify(block.input, null, 2) : '(no input)'}
                            </pre>
                          )}
                        </div>
                      )
                    }

                    if (block.type === 'tool_result') {
                      if (!showTools) return null
                      const isExpanded = allExpanded !== null ? allExpanded : toggledBlocks.has(blockKey)
                      const resultStr = toolResultText(block.content)
                      return (
                        <div key={blockKey} class={styles.toolBlock}>
                          <button
                            class={styles.toolHeader}
                            onClick={() => { setAllExpanded(null); setToggledBlocks(prev => {
                              const next = new Set(prev)
                              next.has(blockKey) ? next.delete(blockKey) : next.add(blockKey)
                              return next
                            }) }}
                          >
                            <ChevronRight size={12} class={clsx(styles.toolChevron, isExpanded && styles.toolChevronOpen)} />
                            <span>Tool Result</span>
                          </button>
                          {isExpanded && (
                            <pre class={styles.toolBody}>
                              {searchTerms.length > 0 ? highlightedSearchText(resultStr, searchTerms) : resultStr}
                            </pre>
                          )}
                        </div>
                      )
                    }

                    if (block.type === 'compaction') {
                      if (!showTools) return null
                      const isExpanded = allExpanded !== null ? allExpanded : !toggledBlocks.has(blockKey)
                      return (
                        <div key={blockKey} class={styles.toolBlock}>
                          <button
                            class={styles.toolHeader}
                            onClick={() => { setAllExpanded(null); setToggledBlocks(prev => {
                              const next = new Set(prev)
                              next.has(blockKey) ? next.delete(blockKey) : next.add(blockKey)
                              return next
                            }) }}
                          >
                            <ChevronRight size={12} class={clsx(styles.toolChevron, isExpanded && styles.toolChevronOpen)} />
                            <Code size={12} />
                            <span>Compaction</span>
                          </button>
                          {isExpanded && (
                            <pre class={styles.toolBody}>
                              {searchTerms.length > 0
                                ? highlightedSearchText(block.text || 'Codex compacted prior context.', searchTerms)
                                : block.text || 'Codex compacted prior context.'}
                            </pre>
                          )}
                        </div>
                      )
                    }

                    return null
                  })}
                </div>
              )
            }}
          />
          {searchTerms.length === 0 && sortOrder === 'desc' && !rawLoadedAll && (
            <button class={styles.loadMoreButton} onClick={loadMoreRaw} disabled={rawLoadingMore}>
              {rawLoadingMore ? 'Loading...' : `Load older entries (${rawEntries.length} of ${rawTotalCount})`}
            </button>
          )}
          </>
        )}
      </div>

      {isActive && !rawLoading && viewMode !== 'terminal' && (
        <ChatInput
          onSend={handleSendMessage}
          sending={isSending}
          placeholder="Send a live message... (Cmd+Enter)"
        />
      )}

      {navPosition && (
        <div class={styles.bottomNav}>
          <button
            class={styles.navButton}
            onClick={navigatePrev}
            title="Previous session (Left arrow)"
            aria-label="Previous session"
          >
            <ChevronLeft size={18} />
          </button>
          <span class={styles.navPosition} data-testid="nav-position">
            {navPosition.current} of {navPosition.total}
          </span>
          <button
            class={styles.navButton}
            onClick={navigateNext}
            title="Next session (Right arrow)"
            aria-label="Next session"
          >
            <ChevronRight size={18} />
          </button>
        </div>
      )}

      {/* Summarize modal */}
      {showSummarizeModal && (
        <div
          class={styles.modalOverlay}
          onClick={(e) => { if (e.target === e.currentTarget) setShowSummarizeModal(false) }}
          role="dialog"
          aria-modal="true"
        >
          <div class={styles.modal}>
            <h2 class={styles.modalTitle}>
              {summarizeModalMode === 'incremental' ? 'New Summary' : 'Summarize Session'}
            </h2>
            {(() => {
              // An unexpected preflight failure blocks the run — say so plainly
              // instead of showing a count the endpoint could not confirm.
              if (modalPlanError) {
                return (
                  <p
                    class={styles.modalSummaryNote}
                    data-testid="session-page--summary-plan-note"
                    data-state="error"
                  >
                    Preflight failed: {modalPlanError}
                  </p>
                )
              }
              const batches = summarizeModalMode === 'incremental' ? newBatches : totalBatches
              const isExact = summarizeModalMode === 'incremental' ? newIsExact : totalIsExact
              const llmCalls = planCalls(summarizeModalMode)
              if (batches == null) {
                return planLoading
                  ? (
                    <p
                      class={styles.modalSummaryNote}
                      data-testid="session-page--summary-plan-note"
                      data-state="calculating"
                    >
                      Calculating batch count…
                    </p>
                  )
                  : null
              }
              if (batches === 0) {
                return (
                  <p
                    class={styles.modalSummaryNote}
                    data-testid="session-page--summary-plan-note"
                    data-state="empty"
                  >
                    No new session content since the last summary — nothing to run.
                  </p>
                )
              }
              // Exact (from the plan): state the real map-batch and LLM-call
              // counts. Estimated (plan in flight or failed): keep the "~" and
              // say so, since the arithmetic estimate undercounts.
              const calls = batches === 1
                ? 'a single pass'
                : isExact
                  ? `${batches} batches + synthesis${llmCalls != null ? ` (${llmCalls} LLM calls)` : ''}`
                  : `~${batches} batches + synthesis (estimate)`
              return (
                <p
                  class={styles.modalSummaryNote}
                  data-testid="session-page--summary-plan-note"
                  data-state={isExact ? 'exact' : 'estimate'}
                >
                  {summarizeModalMode === 'incremental'
                    ? `Folds in session content since the last summary — runs ${calls}.`
                    : `Summarizes the whole session — runs ${calls}.`}
                  {planLoading && ' Recalculating…'}
                </p>
              )
            })()}
            <div class={styles.modalField}>
              <label class={styles.modalLabel}>Assistant</label>
              <select
                class={styles.modalSelect}
                data-testid="session-page--summary-assistant"
                value={selectedAssistant}
                onChange={(e) => {
                  setSelectedAssistant((e.target as HTMLSelectElement).value)
                  setSelectedModel('')
                }}
              >
                {availableBackends.map(b => (
                  <option key={b.key} value={b.key}>{b.name}</option>
                ))}
              </select>
            </div>
            <div class={styles.modalField}>
              <label class={styles.modalLabel}>Model</label>
              <select
                class={styles.modalSelect}
                data-testid="session-page--summary-model"
                value={selectedModel}
                onChange={(e) => setSelectedModel((e.target as HTMLSelectElement).value)}
              >
                {/* An empty value lets the API apply the configured default.
                    Show its model name and omit the duplicate explicit choice. */}
                <option value="">{selectedDefaultModel ? modelDisplayName(selectedAssistant, selectedDefaultModel) : 'Default'}</option>
                <ModelSelectOptions
                  backend={selectedAssistant}
                  models={selectedAssistant === 'claude-code'
                    ? ['opus', 'sonnet', 'haiku', 'fable', ...getSettings().claude.models]
                    : selectedAssistant === 'codex-cli'
                      ? getSettings().codex.models
                      : selectedBackend?.models ?? []}
                  excludeModels={selectedDefaultModel ? [selectedDefaultModel] : []}
                  customModels={selectedAssistant === 'claude-code'
                    ? getSettings().claude.models
                    : selectedAssistant === 'codex-cli'
                      ? getSettings().codex.models.filter(model => !CODEX_FAMILY_MODELS.includes(model))
                      : []}
                />
              </select>
            </div>
            <div class={styles.modalActions}>
              <button
                class={styles.modalCancel}
                onClick={() => setShowSummarizeModal(false)}
                type="button"
              >
                Cancel
              </button>
              <button
                class={styles.modalConfirm}
                onClick={() => {
                  setShowSummarizeModal(false)
                  handleSummarize(summarizeModalMode)
                }}
                // Wait for the preflight plan so the user confirms against the
                // real count, not a stale or estimated one. Also blocked when
                // the preflight errored, or authoritatively reported nothing to
                // run — launching either is a known-doomed request.
                disabled={
                  summaryLoading ||
                  planLoading ||
                  !!modalPlanError ||
                  (summarizeModalMode === 'incremental' ? newBatches === 0 : totalBatches === 0)
                }
                data-testid="session-page--summarize-confirm"
                type="button"
              >
                {planLoading ? <Loader size={14} class={styles.spinning} /> : <Sparkles size={14} />}
                {summarizeModalMode === 'incremental' ? 'New Summary' : 'Summarize'}
              </button>
            </div>
          </div>
        </div>
      )}

      {showDeleteConfirm && (
        <ConfirmModal
          title="Delete Session"
          message="Delete this session? This cannot be undone."
          confirmLabel="Delete"
          variant="danger"
          onConfirm={handleDelete}
          onCancel={() => setShowDeleteConfirm(false)}
        />
      )}

      {snapshotDeleteConfirm && (
        <ConfirmModal
          title="Delete Snapshot"
          message={
            snapshotDeleteConfirm === summaryData?.summary?.id && snapshotsList.length > 1
              ? 'Delete the current summary snapshot? The next most recent snapshot will become current.'
              : snapshotDeleteConfirm === summaryData?.summary?.id
                ? 'Delete the only summary snapshot? This session will have no summary.'
                : 'Delete this snapshot? This cannot be undone.'
          }
          confirmLabel="Delete"
          variant="danger"
          onConfirm={() => handleDeleteSnapshot(snapshotDeleteConfirm)}
          onCancel={() => setSnapshotDeleteConfirm(null)}
        />
      )}

      {showDeleteAllSummariesConfirm && (
        <ConfirmModal
          title="Delete All Summaries"
          message={`Delete all ${snapshotsList.length} summary snapshots for this session? This cannot be undone.`}
          confirmLabel="Delete All"
          variant="danger"
          onConfirm={handleDeleteAllSummaries}
          onCancel={() => setShowDeleteAllSummariesConfirm(false)}
        />
      )}

      {replyDraft && (
          <div
            class={styles.modalOverlay}
            role="dialog"
            aria-modal="true"
            aria-labelledby="chunk-reply-title"
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault()
                event.stopPropagation()
                if (!sendingReply) setReplyDraft(null)
              } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                event.preventDefault()
                event.stopPropagation()
                void handleSendChunkReply()
              }
            }}
          >
            <form
              class={`${styles.modal} ${styles.replyModal}`}
              onSubmit={(event) => {
                event.preventDefault()
                void handleSendChunkReply()
              }}
            >
              <div class={styles.memoryModalHeader}>
                <div>
                  <h3 id="chunk-reply-title" class={styles.modalTitle}>Reply with message</h3>
                  <p class={styles.modalSummaryNote}>To {session.nickname || session.name || session.id} · chunk {replyDraft.chunkId.slice(0, 8)}…</p>
                </div>
              </div>
              <div class={`${styles.modalField} ${styles.replyField}`}>
                <label class={styles.modalLabel} for="chunk-reply-content">Message</label>
                <textarea
                  id="chunk-reply-content"
                  ref={replyInputRef}
                  class={`${styles.modalTextarea} ${styles.replyTextarea}`}
                  value={replyDraft.content}
                  onInput={(event) => setReplyDraft(current => current && ({
                    ...current,
                    content: (event.target as HTMLTextAreaElement).value,
                  }))}
                  disabled={sendingReply}
                />
                  <p class={styles.modalSummaryNote}>Add your reply below the chunk text. Cmd+Enter sends.</p>
              </div>
              <div class={styles.modalActions}>
                <button type="button" class={styles.modalCancel} onClick={() => setReplyDraft(null)} disabled={sendingReply}>Cancel</button>
                <button type="submit" class={styles.modalConfirm} disabled={sendingReply || replyDraft.content.trim() === replyDraft.initialContent.trim()}>
                  {sendingReply ? <Loader size={14} class={styles.spinning} /> : <MessageSquareText size={14} />}
                  {sendingReply ? 'Sending…' : 'Send message'}
                </button>
              </div>
            </form>
          </div>
      )}

      {memoryDraft && (
        <div
          class={styles.modalOverlay}
          role="dialog"
          aria-modal="true"
          aria-labelledby="save-memory-title"
          onClick={(event) => {
            if (event.target === event.currentTarget && !savingMemory) setMemoryDraft(null)
          }}
        >
          <form
            class={`${styles.modal} ${styles.memoryModal}`}
            onSubmit={(event) => {
              event.preventDefault()
              void handleSaveToMemory()
            }}
          >
            <div class={styles.memoryModalHeader}>
              <div>
                <h3 id="save-memory-title" class={styles.modalTitle}>Save to memory</h3>
                <p class={styles.modalSummaryNote}>From chunk {memoryDraft.chunkId.slice(0, 8)}…</p>
              </div>
              <button
                type="button"
                class={styles.memoryModalClose}
                onClick={() => setMemoryDraft(null)}
                aria-label="Close"
                disabled={savingMemory}
              >
                <X size={18} />
              </button>
            </div>

            <div class={styles.modalField}>
              <label class={styles.modalLabel} for="save-memory-project">Project</label>
              <select
                id="save-memory-project"
                class={styles.modalSelect}
                value={memoryProjectId}
                onChange={(event) => setMemoryProjectId((event.target as HTMLSelectElement).value)}
                disabled={savingMemory}
              >
                {memoryProjects.map(project => (
                  <option key={project.id} value={project.id}>{project.display_name || project.name}</option>
                ))}
              </select>
            </div>

            <div class={styles.modalField}>
              <label class={styles.modalLabel} for="save-memory-title-input">Title</label>
              <input
                id="save-memory-title-input"
                class={styles.modalInput}
                value={memoryTitle}
                onInput={(event) => setMemoryTitle((event.target as HTMLInputElement).value)}
                autoFocus
                disabled={savingMemory}
              />
            </div>

            <div class={styles.modalField}>
              <label class={styles.modalLabel} for="save-memory-handle">Handle</label>
              <input
                id="save-memory-handle"
                class={styles.modalInput}
                value={memoryHandle}
                onInput={(event) => setMemoryHandle((event.target as HTMLInputElement).value)}
                placeholder="Optional (generated from title)"
                disabled={savingMemory}
              />
            </div>

            <div class={styles.memoryTypeRow}>
              <div class={styles.modalField}>
                <label class={styles.modalLabel} for="save-memory-type">Type</label>
                <select
                  id="save-memory-type"
                  class={styles.modalSelect}
                  value={memoryType}
                  onChange={(event) => {
                    const type = (event.target as HTMLSelectElement).value
                    setMemoryType(type)
                    setMemorySubtype(memoryTypeHierarchy[type]?.[0] || '')
                  }}
                  disabled={savingMemory}
                >
                  {(() => {
                    const { childTypes } = buildTypeHierarchy(memoryTypes)
                    return memoryTypes.filter(type => !childTypes.has(type.type)).map(type => (
                      <option key={type.type} value={type.type}>
                        {getTypeLabel(type.type)}{memoryTypeHierarchy[type.type] ? ' ▸' : ''}
                      </option>
                    ))
                  })()}
                </select>
              </div>
              {(memoryTypeHierarchy[memoryType]?.length ?? 0) > 0 && (
                <div class={styles.modalField}>
                  <label class={styles.modalLabel} for="save-memory-subtype">Subtype</label>
                  <select
                    id="save-memory-subtype"
                    class={styles.modalSelect}
                    value={memorySubtype}
                    onChange={(event) => setMemorySubtype((event.target as HTMLSelectElement).value)}
                    disabled={savingMemory}
                  >
                    {memoryTypeHierarchy[memoryType].map(type => (
                      <option key={type} value={type}>{getTypeLabel(type)}</option>
                    ))}
                  </select>
                </div>
              )}
            </div>

            <div class={styles.modalField}>
              <label class={styles.modalLabel} for="save-memory-content">Content</label>
              <textarea
                id="save-memory-content"
                class={styles.modalTextarea}
                value={memoryDraft.content}
                onInput={(event) => setMemoryDraft(current => current && ({
                  ...current,
                  content: (event.target as HTMLTextAreaElement).value,
                }))}
                disabled={savingMemory}
              />
            </div>

            <div class={styles.modalField}>
              <label class={styles.modalLabel} for="save-memory-tags">Tags</label>
              <input
                id="save-memory-tags"
                class={styles.modalInput}
                value={memoryTags}
                onInput={(event) => setMemoryTags((event.target as HTMLInputElement).value)}
                placeholder="Comma separated"
                disabled={savingMemory}
              />
            </div>

            <div class={styles.modalActions}>
              <button type="button" class={styles.modalCancel} onClick={() => setMemoryDraft(null)} disabled={savingMemory}>
                Cancel
              </button>
              <button
                type="submit"
                class={styles.modalConfirm}
                disabled={savingMemory || !memoryProjectId || !memoryTitle.trim() || !memoryDraft.content.trim()}
              >
                {savingMemory ? <Loader size={14} class={styles.spinning} /> : <Save size={14} />}
                {savingMemory ? 'Saving…' : 'Save'}
              </button>
            </div>
          </form>
        </div>
      )}

      {contextMenu && (
        <SessionContextMenu
          sessionId={contextMenu.chunkId}
          copyValue={`chunk ${contextMenu.chunkId}`}
          copyLabel="Copy chunk reference"
          copyText={contextMenu.text}
          position={contextMenu.position}
          onClose={() => setContextMenu(null)}
          onShowToast={showToast}
          onSaveToMemory={(text) => openSaveToMemory(contextMenu.chunkId, text)}
          onReplyWithMessage={isActive ? (text) => openChunkReply(contextMenu.chunkId, text) : undefined}
        />
      )}
    </div>
  )
}
