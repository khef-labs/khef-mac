import { useState, useEffect, useLayoutEffect, useCallback, useRef, useMemo } from 'preact/hooks'
import { memo } from 'preact/compat'
import { Link, useLocation, useSearch } from 'wouter-preact'
import { TeamSpacePanel } from '../components/collection/TeamSpacePanel'
import {
  Users, Radio, Clock, FileText, Play, User, Bot, Code, ChevronRight,
  Trash2, Plus, ArrowLeft, ExternalLink, Copy, Pencil, Crown
} from 'lucide-preact'
import clsx from 'clsx'
import {
  getSessionTeam, getSession, deleteSessionTeam, removeTeamMember,
  addTeamMembers, reorderTeamMembers, broadcastToTeam, sendLiveMessage, triggerSessionSync, syncSession,
    getSessions, updateSessionTeam, getActiveSessions, getSessionTranscript, getProjects, createMemory,
} from '../lib/api'
import type { SessionTeam, SessionTeamMember } from '../lib/api'
import type { Project, SessionDetail, SessionChunk, SessionEntry, SessionContentBlock } from '../types'
import { formatRelativeTime } from '../lib/format'
import { renderMarkdown } from '../lib/markdown'
import { ArchiveBadge, ChatInput, SessionTerminal, SessionToolbar } from '../components/session'
import type { ViewMode } from '../components/session'
import { LoadingMessage, ConfirmModal, useToast, VirtualList } from '../components/ui'
import { useLiveUpdates } from '../hooks/useLiveUpdates'
import { useDocumentTitle } from '../hooks'
import { SessionContextMenu } from '../components/shared/SessionContextMenu'
import styles from './TeamBoardPage.module.css'
import sessionStyles from './SessionPage.module.css'

interface TeamBoardPageProps {
  id: string
}

type SegmentRole = 'user' | 'assistant' | 'thinking' | 'tool_use' | 'tool_result'

interface ParsedSegment {
  key: string
  chunkId: string
  role: SegmentRole
  content: string
  toolName?: string
}

const TOOL_MARKER_RE = /^\[Tool: ([^\]]+)\] ?(.*)$/
const TOOL_RESULT_MARKER_RE = /^\[Tool Result: ([^\]]+)\] ?(.*)$/

interface SessionCardProps {
  member: SessionTeamMember
  idx: number
  isLead: boolean
  isSelected: boolean
  isDragging: boolean
  isDropTarget: boolean
  isReordering: boolean
  onSelect: (sessionId: string) => void
  onOpenContextMenu: (member: SessionTeamMember, e: MouseEvent) => void
  onDragStart: (idx: number) => void
  onDragOver: (idx: number, e: DragEvent) => void
  onDragLeave: (idx: number) => void
  onDrop: (idx: number) => void
  onDragEnd: () => void
}


function parseChunkContent(content: string, chunkId: string): ParsedSegment[] {
  const segments: ParsedSegment[] = []
  const lines = content.split('\n')
  let currentRole: SegmentRole | null = null
  let currentContent: string[] = []
  let currentToolName: string | undefined

  const flush = () => {
    if (currentRole && currentContent.length > 0) {
      const seg: ParsedSegment = {
        key: `${chunkId}:${segments.length}`,
          chunkId,
        role: currentRole,
        content: currentContent.join('\n'),
      }
        if ((currentRole === 'tool_use' || currentRole === 'tool_result') && currentToolName) seg.toolName = currentToolName
      segments.push(seg)
    }
    currentContent = []
    currentToolName = undefined
  }

  for (const line of lines) {
    const toolMatch = line.match(TOOL_MARKER_RE)
    if (toolMatch) {
      flush()
      currentRole = 'tool_use'
      currentToolName = toolMatch[1]
      currentContent = [toolMatch[2]]
      continue
    }
      const toolResultMatch = line.match(TOOL_RESULT_MARKER_RE)
      if (toolResultMatch) {
        flush()
        currentRole = 'tool_result'
        currentToolName = toolResultMatch[1]
        currentContent = [toolResultMatch[2]]
        continue
      }
    if (line.startsWith('User: ')) {
      flush()
        const text = line.slice(6)
        const inlineToolResult = text.match(TOOL_RESULT_MARKER_RE)
        if (inlineToolResult) {
          currentRole = 'tool_result'
          currentToolName = inlineToolResult[1]
          currentContent = [inlineToolResult[2]]
        } else {
          const inlineTool = text.match(TOOL_MARKER_RE)
          if (inlineTool) {
            currentRole = 'tool_use'
            currentToolName = inlineTool[1]
            currentContent = [inlineTool[2]]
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
        const inlineTool = text.match(TOOL_MARKER_RE)
        if (inlineTool) {
          currentRole = 'tool_use'
          currentToolName = inlineTool[1]
          currentContent = [inlineTool[2]]
        } else {
          currentRole = 'assistant'
          currentContent = [text]
        }
      }
    } else if (currentRole) {
      currentContent.push(line)
    }
  }

  flush()
  return segments
}

function getRawEntryKey(entry: SessionEntry, fallbackIndex: number): string {
  return entry.uuid || entry.leafUuid || entry.timestamp || `${entry.type}-${fallbackIndex}`
}

function getRawBlockKey(entry: SessionEntry, entryIndex: number, block: SessionContentBlock, blockIndex: number): string {
  const entryKey = getRawEntryKey(entry, entryIndex)
  return `${entryKey}:${block.type}:${block.tool_use_id || block.name || blockIndex}`
}

function getSearchTerms(query: string): string[] {
  return Array.from(new Set(query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean)))
}

const SEARCH_STOP_WORDS = new Set(['a', 'an', 'and', 'are', 'for', 'in', 'is', 'of', 'on', 'or', 'the', 'to'])

function meaningfulSearchTerms(terms: string[]): string[] {
  const meaningful = terms.filter(term => !SEARCH_STOP_WORDS.has(term))
  return meaningful.length > 0 ? meaningful : terms
}

function isExactPhrase(text: string, query: string): boolean {
  const phrase = query.trim().toLocaleLowerCase().replace(/\s+/g, ' ')
  return phrase.includes(' ') && text.toLocaleLowerCase().replace(/\s+/g, ' ').includes(phrase)
}

function closestSearchSpan(text: string, terms: string[]): { start: number; end: number } | null {
  const significant = meaningfulSearchTerms(terms)
  if (significant.length === 0) return null
  const lower = text.toLocaleLowerCase()
  const occurrences: Array<{ start: number; end: number; term: string }> = []
  for (const term of significant) {
    let from = 0
    let count = 0
    while (count < 100) {
      const start = lower.indexOf(term, from)
      if (start < 0) break
      occurrences.push({ start, end: start + term.length, term })
      from = start + Math.max(1, term.length)
      count += 1
    }
  }
  occurrences.sort((a, b) => a.start - b.start)
  const counts = new Map<string, number>()
  let left = 0
  let best: { start: number; end: number } | null = null
  for (let right = 0; right < occurrences.length; right += 1) {
    const current = occurrences[right]
    counts.set(current.term, (counts.get(current.term) || 0) + 1)
    while (counts.size === significant.length && left <= right) {
      const span = { start: occurrences[left].start, end: current.end }
      if (!best || span.end - span.start < best.end - best.start) best = span
      const first = occurrences[left]
      const nextCount = counts.get(first.term)! - 1
      if (nextCount === 0) counts.delete(first.term)
      else counts.set(first.term, nextCount)
      left += 1
    }
  }
  return best
}

function searchRank(text: string, query: string, terms: string[]): number {
  if (isExactPhrase(text, query)) return 0
  const span = closestSearchSpan(text, terms)
  return span ? 1 + span.end - span.start : Number.MAX_SAFE_INTEGER
}

function matchesSearchTerms(text: string, terms: string[]): boolean {
  const haystack = text.toLocaleLowerCase()
  return terms.every(term => haystack.includes(term))
}

function searchExcerpt(text: string, terms: string[], query: string): string {
  if (terms.length === 0 || text.length <= 300) return text
  const lower = text.toLocaleLowerCase()
  const phraseStart = lower.indexOf(query.trim().toLocaleLowerCase())
  const span = phraseStart >= 0
    ? { start: phraseStart, end: phraseStart + query.trim().length }
    : closestSearchSpan(text, terms)
  if (!span) return text.slice(0, 300) + '…'
  const start = Math.max(0, span.start - 75)
  const end = Math.min(text.length, Math.max(start + 300, Math.min(span.end + 90, start + 360)))
  return `${start ? '…' : ''}${text.slice(start, end).trim()}${end < text.length ? '…' : ''}`
}

function chunkReplyContent(text: string): string {
  return `${text.trim().replace(/\r\n?/g, '\n').replace(/\n(?:[ \t]*\n)+/g, '\n')}\n\n`
}

function highlightedSearchText(text: string, terms: string[], query = '') {
  if (terms.length === 0) return text
  const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const phrase = query.trim().split(/\s+/)
  const phrasePattern = phrase.length > 1 ? phrase.map(escapeRegex).join('\\s+') : null
  const exactPhrase = phrasePattern ? new RegExp(`^${phrasePattern}$`, 'i') : null
  const escaped = [...terms]
    .sort((a, b) => b.length - a.length)
    .map(escapeRegex)
  const parts = text.split(new RegExp(`(${[phrasePattern, ...escaped].filter(Boolean).join('|')})`, 'gi'))
  const termSet = new Set(terms)
  return parts.map((part, index) => (exactPhrase?.test(part) || termSet.has(part.toLocaleLowerCase()))
    ? <mark key={index} class={styles.searchHighlight}>{part}</mark>
    : part
  )
}

function rawEntrySearchText(entry: SessionEntry, showThinking = true, showTools = true): string {
  const content = entry.message?.content
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : (content || [])
    return (blocks as SessionContentBlock[]).filter(block => {
      if (block.type === 'thinking' && !showThinking) return false
      if ((block.type === 'tool_use' || block.type === 'tool_result') && !showTools) return false
      return true
    }).map(block => [
    block.text,
    block.thinking,
    block.name,
    block.input ? JSON.stringify(block.input) : '',
    typeof block.content === 'string' ? block.content : block.content ? JSON.stringify(block.content) : '',
  ].filter(Boolean).join(' ')).join(' ')
}

const SessionCard = memo(function SessionCard({
  member,
  idx,
  isLead,
  isSelected,
  isDragging,
  isDropTarget,
  isReordering,
  onSelect,
  onOpenContextMenu,
  onDragStart,
  onDragOver,
  onDragLeave,
  onDrop,
  onDragEnd,
}: SessionCardProps) {
  return (
    <div
      class={clsx(
        styles.sessionCard,
        isSelected && styles.sessionCardSelected,
        isDragging && styles.sessionCardDragging,
        isDropTarget && styles.sessionCardDropTarget,
      )}
      tabIndex={0}
      onClick={() => onSelect(member.session_id)}
      onContextMenu={(e: MouseEvent) => {
        e.preventDefault()
        onOpenContextMenu(member, e)
      }}
      draggable={!isReordering}
      onDragStart={() => onDragStart(idx)}
      onDragOver={(e: DragEvent) => onDragOver(idx, e)}
      onDragLeave={() => onDragLeave(idx)}
      onDrop={() => onDrop(idx)}
      onDragEnd={onDragEnd}
    >
      <div class={styles.sessionCardHeader}>
        <span class={`${styles.statusDot} ${styles[member.status || 'inactive']}`} />
        <span class={styles.sessionNickname}>{member.nickname || member.session_id.slice(0, 8)}</span>
        {isLead && <span class={styles.projectBadge}>Lead</span>}
        {member.project_handle && (
          <span class={styles.projectBadge}>{member.project_handle}</span>
        )}
      </div>
      {member.summary && (
        <div class={styles.sessionSummary}>{member.summary}</div>
      )}
      <div class={styles.sessionMeta}>
        {member.message_count && (
          <span><FileText size={10} /> {member.message_count} msgs</span>
        )}
        {member.last_seen_at && (
          <span><Clock size={10} /> {formatRelativeTime(member.last_seen_at)}</span>
        )}
        {member.status === 'active' && member.context_window_tokens != null && (
          <span class={styles.contextInfo}>
            {Math.round(member.context_window_tokens / 1000)}k ctx
          </span>
        )}
      </div>
    </div>
  )
})


export function TeamBoardPage({ id }: TeamBoardPageProps) {
  const { showToast } = useToast()
  const [, setLocation] = useLocation()
  const teamSearch = useSearch()
  const isTeamSpace = new URLSearchParams(teamSearch).get('view') === 'space'
  const [team, setTeam] = useState<SessionTeam | null>(null)
  const [members, setMembers] = useState<SessionTeamMember[]>([])
  const [isLoading, setIsLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  useDocumentTitle(team?.name ? `Team - ${team.name}` : 'Team - Loading')

  // Focused session
  const [focusedSessionId, setFocusedSessionId] = useState<string | null>(null)
  // Sessions that have ever been focused get a SessionTerminal mounted so
  // the PTY connection and xterm buffer survive switching between members.
  // We never evict; the page unmount tears them down. file_path is captured
  // from member info at first focus.
  const [mountedTerminals, setMountedTerminals] = useState<Map<string, { file_path: string | null }>>(new Map())
  const [focusedSession, setFocusedSession] = useState<SessionDetail | null>(null)
  const [focusedChunks, setFocusedChunks] = useState<SessionChunk[]>([])
  const [focusLoading, setFocusLoading] = useState(false)
  const [showUser, setShowUser] = useState(true)
  const [showAssistant, setShowAssistant] = useState(true)
  const [showThinking, setShowThinking] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
    const [searchContextTarget, setSearchContextTarget] = useState<{ viewMode: 'parsed' | 'raw'; key: string } | null>(null)
  const [sortOrder, setSortOrder] = useState<'desc' | 'asc'>('desc')
  const [showActiveOnly, setShowActiveOnly] = useState(false)
  const [viewMode, setViewMode] = useState<ViewMode>('parsed')
  const [rawEntries, setRawEntries] = useState<SessionEntry[]>([])
  const [rawSource, setRawSource] = useState<'original' | 'backup' | undefined>(undefined)
  const [rawFilePath, setRawFilePath] = useState<string | undefined>(undefined)
  const [rawLoading, setRawLoading] = useState(false)
  const [rawTotalCount, setRawTotalCount] = useState(0)
  const [toggledBlocks, setToggledBlocks] = useState<Set<string>>(new Set())
  const [allExpanded, setAllExpanded] = useState<boolean | null>(true)
    const [showTools, setShowTools] = useState(false)
    const [parsedHtml, setParsedHtml] = useState<Map<string, string>>(new Map())
  const [showCommandsOnly, setShowCommandsOnly] = useState(false)
  const [showBashOnly, setShowBashOnly] = useState(false)
  const [isSending, setIsSending] = useState(false)
  const conversationRef = useRef<HTMLDivElement>(null)
    const [chunkMenu, setChunkMenu] = useState<{ chunkId: string; text: string; position: { x: number; y: number } } | null>(null)
    const [replyDraft, setReplyDraft] = useState<{ initial: string; content: string } | null>(null)
    const [sendingReply, setSendingReply] = useState(false)
    const replyInputRef = useRef<HTMLTextAreaElement>(null)
    const [memoryDraft, setMemoryDraft] = useState<{ text: string; title: string; projectId: string } | null>(null)
    const [memoryProjects, setMemoryProjects] = useState<Array<{ id: string; name: string; handle: string; display_name?: string | null }>>([])
    const [savingMemory, setSavingMemory] = useState(false)

  // Broadcast mode
  const [broadcastMode, setBroadcastMode] = useState(false)
  const [isBroadcasting, setIsBroadcasting] = useState(false)

  // Add session modal
  const [showAddModal, setShowAddModal] = useState(false)
  const [addSearch, setAddSearch] = useState('')
  const [addResults, setAddResults] = useState<SessionDetail[]>([])
  const [addLoading, setAddLoading] = useState(false)

  // Delete confirm
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false)

  // Edit team name
  const [editingName, setEditingName] = useState(false)
  const [savingLead, setSavingLead] = useState(false)
  const [nameDraft, setNameDraft] = useState('')
  const [editingDescription, setEditingDescription] = useState(false)
  const [descriptionExpanded, setDescriptionExpanded] = useState(false)
  const [descriptionDraft, setDescriptionDraft] = useState('')
  const [savingDescription, setSavingDescription] = useState(false)
  const [descriptionHtml, setDescriptionHtml] = useState('')
  const [editingProjects, setEditingProjects] = useState(false)
  const [projectOptions, setProjectOptions] = useState<Project[]>([])
  const [projectDraftIds, setProjectDraftIds] = useState<string[]>([])
  const [savingProjects, setSavingProjects] = useState(false)

  useEffect(() => {
    let active = true
    const content = team?.description || ''
    if (!content) { setDescriptionHtml(''); return }
    renderMarkdown(content, { preserveLineBreaks: true })
      .then(html => { if (active) setDescriptionHtml(html) })
      .catch(() => { if (active) setDescriptionHtml('') })
    return () => { active = false }
  }, [team?.description])

  // Drag reorder
  const [dragIdx, setDragIdx] = useState<number | null>(null)
  const [dragOverIdx, setDragOverIdx] = useState<number | null>(null)
  const [isReordering, setIsReordering] = useState(false)
  const isDragging = dragIdx !== null

  // Context menu
  const [contextMenu, setContextMenu] = useState<{ member: SessionTeamMember; position: { x: number; y: number } } | null>(null)

  // Load team
  const loadTeam = useCallback(async () => {
    try {
      const data = await getSessionTeam(id)
      setTeam(data.team)
      setMembers(data.members)
    } catch (err: any) {
      setError(err.message || 'Failed to load team')
    } finally {
      setIsLoading(false)
    }
  }, [id])

  useEffect(() => { loadTeam() }, [loadTeam])

  // Auto-select first session on initial load
  useEffect(() => {
    if (members.length > 0 && !focusedSessionId) {
      setFocusedSessionId(members[0].session_id)
    }
  }, [members, focusedSessionId])

  // Register the focused session as a mounted terminal once we have a
  // file_path for it (from member info or the loaded session detail). Never
  // evicts — the goal is to keep the PTY warm across focus switches.
  useEffect(() => {
    if (!focusedSessionId) return
    if (mountedTerminals.has(focusedSessionId)) return
    const member = members.find(m => m.session_id === focusedSessionId)
    const filePath = member?.file_path || null
    if (!filePath) return
    setMountedTerminals(prev => {
      if (prev.has(focusedSessionId)) return prev
      const next = new Map(prev)
      next.set(focusedSessionId, { file_path: filePath })
      return next
    })
  }, [focusedSessionId, members, mountedTerminals])

  // Poll team members for status updates (pause during drag)
  useEffect(() => {
    if (!team || isDragging) return
    const poll = setInterval(loadTeam, 15_000)
    return () => clearInterval(poll)
  }, [team?.id, loadTeam, isDragging])

  // Load focused session
  useEffect(() => {
    if (!focusedSessionId) {
      setFocusedSession(null)
      setFocusedChunks([])
      return
    }

    let mounted = true
    setFocusLoading(true)

    async function load() {
      try {
        // Try to find the session by session_id (file UUID)
        const response = await getSession(focusedSessionId!)
        if (!mounted) return
        setFocusedSession(response.session)
        setFocusedChunks(response.chunks || [])
      } catch {
        if (mounted) {
          setFocusedSession(null)
          setFocusedChunks([])
        }
      } finally {
        if (mounted) setFocusLoading(false)
      }
    }

    load()
    return () => { mounted = false }
  }, [focusedSessionId])

  // Derive project dir from focused session file path
  const rawProjectDir = useMemo(() => {
    if (!focusedSession?.file_path) return ''
    return focusedSession.file_path.split('/projects/')[1]?.split('/')[0] || ''
  }, [focusedSession?.file_path])

  // Load raw entries when view mode switches to raw — loads newest entries first
  useEffect(() => {
    if (viewMode !== 'raw' || !focusedSession?.id || !rawProjectDir) return
    let mounted = true
    setRawLoading(true)
    setRawEntries([])
    setRawTotalCount(0)
    const RAW_PAGE_SIZE = 500

    getSessionTranscript('claude-code', rawProjectDir, focusedSession.id, { limit: 1, offset: 0 })
      .then(meta => {
        if (!mounted) return
        const total = meta.pagination?.total_count ?? 0
        setRawTotalCount(total)
        if (total === 0) return
        const offset = Math.max(0, total - RAW_PAGE_SIZE)
        return getSessionTranscript('claude-code', rawProjectDir, focusedSession.id, { limit: RAW_PAGE_SIZE, offset })
          .then(data => {
            if (!mounted) return
            setRawEntries(data.session?.entries || [])
            setRawSource(data.session?.source)
            setRawFilePath(data.session?.file_path)
          })
      })
      .catch(() => {})
      .finally(() => { if (mounted) setRawLoading(false) })
    return () => { mounted = false }
  }, [viewMode, focusedSession?.id, rawProjectDir])

  // Refresh raw entries tail — append new entries that appeared since last load.
  // Triggered by SSE `session.updated` deltas so the Raw view stays live like Parsed.
  const refreshRawTail = useCallback(async () => {
    if (viewMode !== 'raw' || !rawProjectDir || !focusedSession?.id) return
    if (rawLoading) return
    try {
      const meta = await getSessionTranscript('claude-code', rawProjectDir, focusedSession.id, { limit: 1, offset: 0 })
      const newTotal = meta.pagination?.total_count ?? 0
      if (newTotal <= rawTotalCount) return
      const delta = newTotal - rawTotalCount
      const data = await getSessionTranscript('claude-code', rawProjectDir, focusedSession.id, { limit: delta, offset: rawTotalCount })
      const newer = data.session?.entries || []
      if (newer.length === 0) return
      setRawEntries(prev => [...prev, ...newer])
      setRawTotalCount(newTotal)
    } catch {
      // Silent — next delta or manual refresh will retry
    }
  }, [viewMode, rawProjectDir, focusedSession?.id, rawTotalCount, rawLoading])

  // SSE handles live updates; a single-file sync recovers missed watcher events.
  const focusedMemberActive = members.some(m => m.session_id === focusedSessionId && m.status === 'active')
  useEffect(() => {
    if (!focusedMemberActive || !focusedSessionId) return
    let mounted = true
    let inFlight = false

    const refresh = async () => {
      if (inFlight || document.visibilityState === 'hidden') return
      inFlight = true
      try {
        try { await syncSession(focusedSessionId) } catch { /* Continue with the latest stored session. */ }
        const response = await getSession(focusedSessionId)
        if (!mounted) return
        setFocusedSession(response.session)
        setFocusedChunks(response.chunks || [])
        if (viewMode === 'raw') void refreshRawTail()
      } catch {} finally { inFlight = false }
    }
    const poll = setInterval(() => void refresh(), 60_000)
    const onVisibilityChange = () => { if (document.visibilityState === 'visible') void refresh() }
    document.addEventListener('visibilitychange', onVisibilityChange)

    return () => {
      mounted = false
      clearInterval(poll)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [focusedSessionId, focusedMemberActive, viewMode, refreshRawTail])

  // Live updates: patch member cards from sessions:active and refetch the
  // focused session when its room fires a delta. Complements the existing
  // polls; when the watcher is off those continue to drive updates.
  const liveRooms = useMemo(() => {
    const rooms = ['sessions:active']
    if (focusedSessionId) rooms.push(`session:${focusedSessionId}`)
    return rooms
  }, [focusedSessionId])

  useLiveUpdates(
    liveRooms,
    useCallback(
      (room, delta) => {
        if (room === 'sessions:active') {
          if (delta.type === 'session.updated') {
            setMembers((prev) =>
              prev.map((m) =>
                m.session_id === delta.session_id
                  ? { ...m, message_count: delta.message_count, last_seen_at: delta.at }
                  : m
              )
            )
            return
          }
          if (delta.type === 'session.ended') {
            setMembers((prev) =>
              prev.map((m) =>
                m.session_id === delta.session_id
                  ? { ...m, status: 'ended', ended_at: delta.ended_at }
                  : m
              )
            )
            return
          }
          return
        }

        if (room.startsWith('session:') && delta.type !== 'session.created') {
          // Only refetch when the delta is for the currently focused session
          const id = room.slice('session:'.length)
          if (id !== focusedSessionId) return
          getSession(id)
            .then((response) => {
              setFocusedSession(response.session)
              setFocusedChunks(response.chunks || [])
            })
            .catch(() => {
              // Silent — next delta or poll will retry
            })
          if (viewMode === 'raw') {
            refreshRawTail()
          }
        }
      },
      [focusedSessionId, viewMode, refreshRawTail]
    )
  )

  // Reset raw state when switching sessions
  useEffect(() => {
    setRawEntries([])
    setRawSource(undefined)
    setRawFilePath(undefined)
    setRawTotalCount(0)
    setToggledBlocks(new Set())
    setAllExpanded(true)
      setSearchContextTarget(null)
      setChunkMenu(null)
      setReplyDraft(null)
  }, [focusedSessionId])

    useEffect(() => {
      if (!replyDraft) return
      const frame = requestAnimationFrame(() => {
        replyInputRef.current?.focus()
        replyInputRef.current?.setSelectionRange(replyInputRef.current.value.length, replyInputRef.current.value.length)
      })
      return () => cancelAnimationFrame(frame)
    }, [replyDraft?.initial])

    useEffect(() => {
      if (!replyDraft) return
      const handleKey = (event: KeyboardEvent) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          if (!sendingReply) setReplyDraft(null)
        }
      }
      window.addEventListener('keydown', handleKey)
      return () => window.removeEventListener('keydown', handleKey)
    }, [replyDraft, sendingReply])

    const openChunkMenu = useCallback((event: MouseEvent, chunkId: string, text: string) => {
      event.preventDefault()
      setChunkMenu({ chunkId, text, position: { x: event.clientX, y: event.clientY } })
    }, [])

    const sendChunkReply = useCallback(async () => {
      if (!focusedSessionId || !replyDraft || sendingReply || replyDraft.content.trim() === replyDraft.initial.trim()) return
      setSendingReply(true)
      try {
        await sendLiveMessage(focusedSessionId, replyDraft.content.trim())
        setReplyDraft(null)
        showToast('Message sent')
      } catch (err: any) {
        showToast(err?.message || 'Failed to send message')
      } finally {
        setSendingReply(false)
      }
    }, [focusedSessionId, replyDraft, sendingReply, showToast])

    const openSaveToMemory = useCallback(async (text: string) => {
      const projects = memoryProjects.length ? memoryProjects : await getProjects()
      setMemoryProjects(projects)
      const project = projects.find(p => p.handle === team?.project_handle) || projects[0]
      const firstLine = text.split('\n').map(line => line.trim()).find(Boolean) || 'Session excerpt'
      setMemoryDraft({ text, title: firstLine.slice(0, 90), projectId: project?.id || '' })
    }, [memoryProjects, team?.project_handle])

    const saveChunkMemory = useCallback(async () => {
      if (!memoryDraft?.projectId || !memoryDraft.title.trim()) return
      setSavingMemory(true)
      try {
        const title = memoryDraft.title.trim()
        const memory = await createMemory(memoryDraft.projectId, {
          title,
          handle: title.toLocaleLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''),
          content: memoryDraft.text,
          type: 'project-note',
        })
        setMemoryDraft(null)
        showToast('Saved to memory', { label: 'View', onClick: () => setLocation(`/memories/${memory.id}`) }, { persistent: true })
      } catch (err: any) {
        showToast(err?.message || 'Failed to save memory')
      } finally {
        setSavingMemory(false)
      }
    }, [memoryDraft, setLocation, showToast])

  const handleBroadcast = useCallback(async (content: string) => {
    if (!team || !content.trim()) return
    setIsBroadcasting(true)
    try {
      const result = await broadcastToTeam(team.id, content.trim())
      showToast(`Broadcast sent to ${result.recipients} session${result.recipients !== 1 ? 's' : ''}`)
    } catch (err: any) {
      showToast(err.message || 'Broadcast failed')
    } finally {
      setIsBroadcasting(false)
    }
  }, [team, showToast])

  const handleSendMessage = useCallback(async (content: string) => {
    if (broadcastMode) {
      await handleBroadcast(content)
      return
    }
    if (!focusedSessionId) return
    setIsSending(true)
    try {
      await sendLiveMessage(focusedSessionId, content)
      showToast('Message sent')
    } catch (err: any) {
      showToast(err.message || 'Failed to send message')
    } finally {
      setIsSending(false)
    }
  }, [focusedSessionId, broadcastMode, handleBroadcast, showToast])

  async function changeLead(lead: string | null) {
    if (!team || savingLead) return
    setSavingLead(true)
    try {
      const { team: updated } = await updateSessionTeam(team.id, { lead_session_id: lead })
      if (updated.lead_session_id !== lead) throw new Error('The team lead change was not saved.')
      setTeam(prev => prev?.id === updated.id ? { ...prev, lead_session_id: updated.lead_session_id } : prev)
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not update the team lead')
    } finally {
      setSavingLead(false)
    }
  }

  const handleRemoveMember = useCallback(async (sessionId: string) => {
    if (!team) return
    try {
      await removeTeamMember(team.id, sessionId)
      setMembers(prev => prev.filter(m => m.session_id !== sessionId))
      setTeam(prev => prev?.lead_session_id === sessionId ? { ...prev, lead_session_id: null } : prev)
      if (focusedSessionId === sessionId) setFocusedSessionId(null)
      showToast('Session removed from team')
    } catch {
      showToast('Failed to remove session')
    }
  }, [team, focusedSessionId, showToast])

  const handleDelete = useCallback(async () => {
    if (!team) return
    try {
      await deleteSessionTeam(team.id)
      setLocation('/teams')
    } catch {
      showToast('Failed to delete team')
    }
  }, [team, setLocation, showToast])

  const handleNameSave = useCallback(async () => {
    if (!team || !nameDraft.trim()) return
    try {
      const { team: updated } = await updateSessionTeam(team.id, { name: nameDraft.trim() })
      setTeam(prev => prev ? { ...prev, name: updated.name } : prev)
    } catch {}
    setEditingName(false)
  }, [team, nameDraft])

  const handleDescriptionSave = useCallback(async () => {
    if (!team || savingDescription) return
    setSavingDescription(true)
    try {
      const { team: updated } = await updateSessionTeam(team.id, { description: descriptionDraft.trim() })
      setTeam(prev => prev ? { ...prev, description: updated.description, updated_at: updated.updated_at } : prev)
      setEditingDescription(false)
      setDescriptionExpanded(false)
      showToast('Description saved')
    } catch (err: any) {
      showToast(err?.message || 'Failed to save description')
    } finally {
      setSavingDescription(false)
    }
  }, [team, descriptionDraft, savingDescription, showToast])

  const openProjectEditor = useCallback(async () => {
    if (!team) return
    try {
      const options = await getProjects()
      setProjectOptions(options)
      setProjectDraftIds(team.projects?.map(project => project.id) || (team.project_id ? [team.project_id] : []))
      setEditingProjects(true)
    } catch (err: any) {
      showToast(err?.message || 'Could not load projects')
    }
  }, [team, showToast])

  const handleProjectsSave = useCallback(async () => {
    if (!team || savingProjects) return
    setSavingProjects(true)
    try {
      const { team: updated } = await updateSessionTeam(team.id, { projects: projectDraftIds })
      setTeam(prev => prev ? {
        ...prev,
        projects: updated.projects,
        project_id: updated.project_id,
        project_handle: updated.project_handle,
        project_name: updated.project_name,
        updated_at: updated.updated_at,
      } : prev)
      setEditingProjects(false)
      showToast('Projects updated')
    } catch (err: any) {
      showToast(err?.message || 'Failed to update projects')
    } finally {
      setSavingProjects(false)
    }
  }, [team, projectDraftIds, savingProjects, showToast])

  // Add session search — show active sessions by default, search on input
  useEffect(() => {
    if (!showAddModal) {
      setAddResults([])
      return
    }
    let mounted = true
    setAddLoading(true)

    const load = async () => {
      try {
        if (addSearch.length >= 1) {
          // Fetch recent sessions and filter by nickname/session_id client-side
          const data = await getSessions({ limit: 100 })
          const q = addSearch.toLowerCase()
          const filtered = (data.sessions || []).filter(s =>
            (s.nickname && s.nickname.toLowerCase().includes(q)) ||
            s.id.toLowerCase().includes(q) ||
            (s.summary && s.summary.toLowerCase().includes(q))
          )
          if (mounted) setAddResults(filtered)
        } else {
          // Show active sessions by default
          const data = await getActiveSessions()
          if (mounted) {
            // Map active sessions to SessionDetail-like shape for display
            const sessions = (data.sessions || []).map((s: any) => ({
              id: s.id,
              nickname: s.nickname,
              summary: s.transcript?.summary || null,
              message_count: s.transcript?.message_count || null,
            })) as unknown as SessionDetail[]
            setAddResults(sessions)
          }
        }
      } catch {}
      if (mounted) setAddLoading(false)
    }

    const timer = setTimeout(load, addSearch.length >= 1 ? 200 : 0)
    return () => { mounted = false; clearTimeout(timer) }
  }, [showAddModal, addSearch])

  const handleAddSession = useCallback(async (sessionId: string) => {
    if (!team) return
    try {
      await addTeamMembers(team.id, [sessionId])
      await loadTeam()
      showToast('Session added to team')
    } catch {
      showToast('Failed to add session')
    }
  }, [team, loadTeam, showToast])

  const handleRefreshFocused = useCallback(async () => {
    if (!focusedSessionId) return
    try {
      await triggerSessionSync({ force: true })
      const response = await getSession(focusedSessionId)
      setFocusedSession(response.session)
      setFocusedChunks(response.chunks || [])
      showToast('Refreshed')
    } catch {}
  }, [focusedSessionId, showToast])

  const handleMemberDrop = useCallback(async (dropIdx: number) => {
    if (dragIdx === null || dragIdx === dropIdx || isReordering) {
      setDragIdx(null)
      setDragOverIdx(null)
      return
    }

    const previousMembers = members
    const reordered = [...members]
    const [moved] = reordered.splice(dragIdx, 1)
    reordered.splice(dropIdx, 0, moved)

    setMembers(reordered)
    setDragIdx(null)
    setDragOverIdx(null)
    setIsReordering(true)

    try {
      await reorderTeamMembers(id, reordered.map(m => m.session_id))
    } catch {
      setMembers(previousMembers)
      showToast('Failed to save session order')
    } finally {
      setIsReordering(false)
    }
  }, [dragIdx, id, isReordering, members, showToast])

  const handleSelectSession = useCallback((sessionId: string) => {
    setFocusedSessionId(sessionId)
  }, [])

  const handleOpenContextMenu = useCallback((member: SessionTeamMember, e: MouseEvent) => {
    setContextMenu({ member, position: { x: e.clientX, y: e.clientY } })
  }, [])

  const handleMemberDragStart = useCallback((idx: number) => {
    setDragIdx(idx)
  }, [])

  const handleMemberDragOver = useCallback((idx: number, e: DragEvent) => {
    e.preventDefault()
    setDragOverIdx(prev => (prev === idx ? prev : idx))
  }, [])

  const handleMemberDragLeave = useCallback((idx: number) => {
    setDragOverIdx(prev => (prev === idx ? null : prev))
  }, [])

  const handleMemberDragEnd = useCallback(() => {
    setDragIdx(null)
    setDragOverIdx(null)
  }, [])

  const handleDropAtIndex = useCallback((idx: number) => {
    void handleMemberDrop(idx)
  }, [handleMemberDrop])

  const searchTerms = useMemo(() => getSearchTerms(searchQuery), [searchQuery])
    const highlightTerms = useMemo(() => meaningfulSearchTerms(searchTerms), [searchTerms])
    const changeSearch = useCallback((value: string) => {
      setSearchQuery(value)
      setSearchContextTarget(null)
    }, [])
    const changeViewMode = useCallback((mode: ViewMode) => {
      setViewMode(mode)
      setSearchContextTarget(null)
    }, [])

  // Dragging a session should not re-parse the focused transcript on every hover update.
  const segments = useMemo(() => {
    return focusedChunks
      .flatMap(chunk => parseChunkContent(chunk.content, chunk.id))
      .filter(s => s.content.trim().length > 0)
      .filter(s => {
          if (s.role === 'tool_use' || s.role === 'tool_result') {
          if (!showTools) return false
            if (showBashOnly && (s.role === 'tool_result' || s.toolName !== 'Bash')) return false
          return true
        }
        if (s.role === 'user' && !showUser) return false
        if (s.role === 'assistant' && !showAssistant) return false
        if (s.role === 'thinking' && !showThinking) return false
        return true
      })
      .reverse()
    }, [focusedChunks, showUser, showAssistant, showThinking, showTools, showBashOnly, showCommandsOnly])

  const sortedSegments = useMemo(
    () => (sortOrder === 'asc' ? [...segments].reverse() : segments),
    [segments, sortOrder]
  )
    const matchingSegments = useMemo(() => searchTerms.length === 0 ? sortedSegments : sortedSegments.filter(s =>
      matchesSearchTerms(`${s.toolName || ''} ${s.content}`, searchTerms)
    ).sort((a, b) => searchRank(`${a.toolName || ''} ${a.content}`, searchQuery, searchTerms) - searchRank(`${b.toolName || ''} ${b.content}`, searchQuery, searchTerms)), [sortedSegments, searchTerms, searchQuery])
    const parsedContextOpen = searchContextTarget?.viewMode === 'parsed'
    const displayedSegments = parsedContextOpen ? sortedSegments : matchingSegments

    useEffect(() => {
      if (viewMode !== 'parsed') return
      let active = true
      const contents = Array.from(new Set(sortedSegments
        .filter(segment => segment.role === 'user' || segment.role === 'assistant' || segment.role === 'thinking')
        .map(segment => segment.content)
        .filter(content => !parsedHtml.has(content))))
      if (contents.length === 0) return
      Promise.all(contents.map(content => renderMarkdown(content)
        .then(html => [content, html] as const)
        .catch(() => null)))
        .then(pairs => {
          if (!active) return
          if (pairs.every(pair => pair === null)) return
          setParsedHtml(previous => {
            const next = new Map(previous)
            for (const pair of pairs) {
              if (pair) next.set(pair[0], pair[1])
            }
            return next
          })
        })
      return () => { active = false }
    }, [viewMode, sortedSegments, parsedHtml])

  const filteredRawEntries = useMemo(() => {
    const orderedEntries = sortOrder === 'desc' ? [...rawEntries].reverse() : rawEntries

      return orderedEntries.filter(entry => {
      if (!entry.message) return false
      if (!showUser && entry.type === 'user') return false
      if (!showAssistant && entry.type === 'assistant') return false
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
          return false
        })
        if (!hasVisibleBlock) return false
      } else if (typeof entry.message.content === 'string' && !entry.message.content.trim()) {
        return false
      }
      return true
    })
  }, [
    rawEntries,
    showAssistant,
    showBashOnly,
    showCommandsOnly,
    showThinking,
    showTools,
    showUser,
    sortOrder,
  ])
    const matchingRawEntries = useMemo(() => searchTerms.length === 0 ? filteredRawEntries : filteredRawEntries.filter(entry =>
      matchesSearchTerms(rawEntrySearchText(entry, showThinking, showTools), searchTerms)
    ).sort((a, b) => searchRank(rawEntrySearchText(a, showThinking, showTools), searchQuery, searchTerms) - searchRank(rawEntrySearchText(b, showThinking, showTools), searchQuery, searchTerms)), [filteredRawEntries, searchTerms, searchQuery, showThinking, showTools])
    const rawContextOpen = searchContextTarget?.viewMode === 'raw'
    const displayedRawEntries = rawContextOpen ? filteredRawEntries : matchingRawEntries

  const focusedMember = useMemo(
    () => members.find(m => m.session_id === focusedSessionId),
    [members, focusedSessionId]
  )
  const activeMemberCount = useMemo(
    () => members.filter(m => m.status === 'active').length,
    [members]
  )
  const visibleMembers = useMemo(
    () => (showActiveOnly ? members.filter(m => m.status === 'active') : members),
    [members, showActiveOnly]
  )
  const isActiveSession = focusedMember?.status === 'active'


  if (isLoading) return <div class={styles.page}><div class={styles.loading}>Loading team...</div></div>
  if (error || !team) return <div class={styles.page}><div class={styles.error}>{error || 'Team not found'}</div></div>
  const descriptionPreview = team.description?.replace(/\s+/g, ' ').trim() || ''
  const associatedProjects = team.projects?.length ? team.projects : team.project_handle
    ? [{ id: team.project_id || team.project_handle, handle: team.project_handle, name: team.project_name || team.project_handle }]
    : []
  const projectDraftChanged = projectDraftIds.length !== associatedProjects.length ||
    projectDraftIds.some(projectId => !associatedProjects.some(project => project.id === projectId))

  return (
    <div class={styles.page}>
      {/* Top Bar */}
      <div class={styles.topbar}>
        <Link href="/teams" class={styles.backLink}><ArrowLeft size={14} /></Link>
        {editingName ? (
          <input
            class={styles.nameInput}
            value={nameDraft}
            onInput={(e) => setNameDraft((e.target as HTMLInputElement).value)}
            onKeyDown={(e) => { if (e.key === 'Enter') handleNameSave(); if (e.key === 'Escape') setEditingName(false) }}
            onBlur={handleNameSave}
            autoFocus
          />
        ) : (
          <h1 class={styles.teamTitle} onClick={() => { setNameDraft(team.name); setEditingName(true) }}>
            {team.name}
          </h1>
        )}
        <div class={styles.projectAffiliations}>
          <div class={styles.projectBadgeList}>
            {associatedProjects.map(project => (
              <span key={project.id} class={styles.projectBadge} title={project.name}>{project.name}</span>
            ))}
          </div>
          <button type="button" class={styles.projectEditButton} aria-label="Edit team projects" title="Edit team projects" onClick={() => void openProjectEditor()}>
            <Pencil size={12} />
          </button>
          {editingProjects && (
            <form class={styles.projectPopover} onSubmit={(event) => { event.preventDefault(); void handleProjectsSave() }}>
              <strong>Associated projects</strong>
              <div class={styles.projectChoices}>
                {projectOptions.map(project => (
                  <label key={project.id}>
                    <input
                      type="checkbox"
                      checked={projectDraftIds.includes(project.id)}
                      onChange={(event) => setProjectDraftIds(current =>
                        (event.target as HTMLInputElement).checked
                          ? [...current, project.id]
                          : current.filter(projectId => projectId !== project.id)
                      )}
                      disabled={savingProjects}
                    />
                    {project.display_name || project.name}
                  </label>
                ))}
                {projectOptions.length === 0 && <span>No projects available</span>}
              </div>
              <div class={styles.projectActions}>
                <button type="button" onClick={() => setEditingProjects(false)} disabled={savingProjects}>Cancel</button>
                <button type="submit" disabled={savingProjects || !projectDraftChanged}>{savingProjects ? 'Saving…' : 'Save projects'}</button>
              </div>
            </form>
          )}
        </div>
        <span class={styles.teamMeta}>
          <Radio size={12} class={styles.activeIcon} />
          {activeMemberCount} active / {members.length} sessions
        </span>
        <div style={{ marginLeft: 'auto' }} />
        <button class={styles.deleteTeamBtn} onClick={() => setShowDeleteConfirm(true)} title="Delete team">
          <Trash2 size={14} />
        </button>
      </div>

        <section class={`${styles.descriptionBar} ${editingDescription ? styles.descriptionBarEditing : ''} ${descriptionExpanded && !editingDescription ? styles.descriptionBarExpanded : ''}`} aria-label="Team description">
          {editingDescription ? (
            <form class={styles.descriptionForm} onSubmit={(event) => { event.preventDefault(); void handleDescriptionSave() }}>
              <textarea
                class={styles.descriptionInput}
                aria-label="Team description text"
                value={descriptionDraft}
                onInput={(event) => setDescriptionDraft((event.target as HTMLTextAreaElement).value)}
                onFocus={(event) => { event.currentTarget.scrollTop = 0 }}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') { event.preventDefault(); setEditingDescription(false); setDescriptionExpanded(false) }
                  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void handleDescriptionSave() }
                }}
                disabled={savingDescription}
                autoFocus
              />
              <div class={styles.descriptionActions}>
                <button type="button" onClick={() => { setEditingDescription(false); setDescriptionExpanded(false) }} disabled={savingDescription}>Cancel</button>
                <button type="submit" disabled={savingDescription || descriptionDraft.trim() === (team.description || '').trim()}>
                  {savingDescription ? 'Saving…' : 'Save description'}
                </button>
              </div>
            </form>
          ) : (
            <>
              {team.description ? (
                descriptionExpanded ? (
                  <div class={styles.descriptionExpandedContent}>
                    {descriptionHtml
                      ? <div class={styles.descriptionMarkdown} dangerouslySetInnerHTML={{ __html: descriptionHtml }} />
                      : <div class={styles.descriptionMarkdown} style={{ whiteSpace: 'pre-wrap' }}>{team.description}</div>}
                  </div>
                ) : (
                  <button
                    type="button"
                    class={styles.descriptionToggle}
                    onClick={() => setDescriptionExpanded(true)}
                    aria-label="Expand team description"
                    aria-expanded="false"
                  >
                    <span class={styles.descriptionText}>{descriptionPreview}</span>
                    <ChevronRight size={14} class={styles.descriptionChevron} />
                  </button>
                )
              ) : (
                <span class={styles.descriptionEmpty}>Add a description to keep the team’s scope clear.</span>
              )}
              {team.description && descriptionExpanded && (
                <button type="button" class={styles.descriptionCollapse} onClick={() => setDescriptionExpanded(false)} aria-label="Collapse team description" aria-expanded="true"><ChevronRight size={14} class={styles.descriptionChevronExpanded} /></button>
              )}
              <button
                type="button"
                class={styles.descriptionEditButton}
                onClick={() => { setDescriptionDraft(team.description || ''); setEditingDescription(true) }}
                aria-label={team.description ? 'Edit team description' : 'Add team description'}
              >
                <Pencil size={12} />
              </button>
            </>
          )}
        </section>

      <nav class={styles.teamViews} aria-label="Team views">
        <Link href={`/teams/${id}`} aria-current={!isTeamSpace ? 'page' : undefined}>Board</Link>
        <Link href={`/teams/${id}?view=space`} aria-current={isTeamSpace ? 'page' : undefined}>Team Space</Link>
      </nav>
      {isTeamSpace && <TeamSpacePanel team={team} />}
      <div class={styles.main} style={isTeamSpace ? { display: 'none' } : undefined}>
        {/* Left Panel - Session Cards */}
        <div class={styles.sessionsPanel}>
          <div class={styles.sessionsPanelHeader}>
            <h2>Sessions</h2>
            <button
              class={`${styles.filterBtn} ${showActiveOnly ? styles.filterBtnOn : ''}`}
              onClick={() => setShowActiveOnly(v => !v)}
              title={showActiveOnly ? 'Showing active sessions only' : 'Show active sessions only'}
              data-testid="team-board--filter-active"
            >
              <Radio size={11} /> Active
            </button>
            <button class={styles.addBtn} onClick={() => { setShowAddModal(true); setAddSearch('') }}>
              <Plus size={12} /> Add
            </button>
          </div>
          <div class={styles.sessionsList}>
            {visibleMembers.map((member) => {
              const idx = members.indexOf(member)
              return (
              <SessionCard
                key={member.session_id}
                member={member}
                isLead={team.lead_session_id === member.session_id}
                idx={idx}
                isSelected={focusedSessionId === member.session_id}
                isDragging={dragIdx === idx}
                isDropTarget={dragOverIdx === idx && dragIdx !== idx}
                isReordering={isReordering}
                onSelect={handleSelectSession}
                onOpenContextMenu={handleOpenContextMenu}
                onDragStart={handleMemberDragStart}
                onDragOver={handleMemberDragOver}
                onDragLeave={handleMemberDragLeave}
                onDrop={handleDropAtIndex}
                onDragEnd={handleMemberDragEnd}
              />
              )
            })}
            {members.length === 0 && (
              <div class={styles.emptyMembers}>
                No sessions yet. Click "Add" to add sessions.
              </div>
            )}
            {members.length > 0 && visibleMembers.length === 0 && (
              <div class={styles.emptyMembers}>
                No active sessions.
              </div>
            )}
          </div>
        </div>

        {/* Right Panel - Focused Session */}
        <div class={styles.focusPanel}>
          {!focusedSessionId ? (
            <div class={styles.focusEmpty}>
              <Users size={48} class={styles.focusEmptyIcon} />
              <p>Select a session to view its conversation</p>
            </div>
          ) : (
            <div class={styles.focusContent}>
              <div class={styles.focusHeader}>
                <span class={`${styles.statusDot} ${styles[focusedMember?.status || 'inactive']}`} />
                <span class={styles.focusTitle}>
                  {focusedSession?.nickname || focusedMember?.nickname || focusedSessionId.slice(0, 8)}
                </span>
                {isActiveSession && (
                  <span class={styles.liveIndicator}><span class={styles.liveDot} /> Live</span>
                )}
                {focusedMember?.resumable && !isActiveSession && (
                  <button class={styles.resumeBtn} onClick={() => {
                    navigator.clipboard.writeText(`claude --resume ${focusedSessionId}`)
                    showToast('Resume command copied')
                  }}>
                    <Play size={10} /> Resume
                  </button>
                )}
              </div>
              <SessionToolbar
                class={styles.focusToolbar}
                searchQuery={searchQuery}
                  onSearchChange={changeSearch}
                  searchResultCount={viewMode === 'raw' ? matchingRawEntries.length : matchingSegments.length}
                viewMode={viewMode}
                  onViewModeChange={changeViewMode}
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
                onRefresh={handleRefreshFocused}
                sessionId={focusedSession?.id || focusedSessionId || undefined}
                filePath={rawFilePath || focusedSession?.file_path || focusedMember?.file_path || undefined}
                statsSlot={focusedSession && (
                  <>
                    {focusedSession.message_count && (
                      <span><FileText size={12} /> {focusedSession.message_count} msgs</span>
                    )}
                    {focusedSession.context_window_tokens != null && focusedSession.context_window_tokens > 0 && (
                      <span>{Math.round(focusedSession.context_window_tokens / 1000)}k ctx</span>
                    )}
                  </>
                )}
              />

                {searchTerms.length > 0 && searchContextTarget?.viewMode === viewMode && (
                  <div class={styles.searchContextBar}>
                    Showing the selected result in context.
                    <button type="button" onClick={() => setSearchContextTarget(null)}>Back to results</button>
                  </div>
                )}

              <div class={styles.conversation} ref={conversationRef}>
                {/* Keep every ever-focused session's SessionTerminal mounted
                    so the user can switch between member PTYs without
                    losing their xterm buffer or websocket. Only the focused
                    one is shown when in Terminal view. */}
                {Array.from(mountedTerminals.entries()).map(([sid, meta]) => (
                  <div
                    key={sid}
                    class={(viewMode === 'terminal' && sid === focusedSessionId) ? styles.terminalShell : styles.terminalShellHidden}
                  >
                    <SessionTerminal sessionId={sid} filePath={meta.file_path} />
                  </div>
                ))}
                {viewMode === 'terminal' ? null : focusLoading ? (
                  <div class={styles.focusEmpty}><p>Loading session...</p></div>
                ) : !focusedSession ? (
                  <div class={styles.focusEmpty}><p>Session not synced yet</p></div>
                ) : viewMode === 'parsed' ? (
                  <VirtualList
                      items={displayedSegments}
                    containerRef={conversationRef}
                    estimateHeight={96}
                      identity={`${focusedSessionId}-parsed-${parsedContextOpen ? 'context' : 'matches'}`}
                    getItemKey={(segment) => segment.key}
                      scrollToKey={parsedContextOpen ? searchContextTarget?.key : null}
                    renderItem={(segment) => {
                        const resultProps = {
                          onClick: searchTerms.length > 0 && !parsedContextOpen
                            ? () => setSearchContextTarget({ viewMode: 'parsed' as const, key: segment.key })
                            : undefined,
                          onContextMenu: (e: MouseEvent) => openChunkMenu(e, segment.chunkId, segment.content),
                        }
                        const resultClass = searchTerms.length > 0 && !parsedContextOpen && styles.searchResultClickable
                        const targetClass = parsedContextOpen && searchContextTarget?.key === segment.key && styles.searchContextTarget
                      if (segment.role === 'tool_use') {
                        const isCommand = segment.toolName === 'Bash'
                        return (
                              <div class={clsx(styles.toolBlock, resultClass, targetClass)} {...resultProps}>
                            <div
                              class={clsx(styles.toolHeader, isCommand && styles.toolHeaderCommand)}
                              style={{ cursor: 'default' }}
                            >
                              <Code size={12} />
                                <span>Tool: {highlightedSearchText(segment.toolName || 'unknown', highlightTerms)}</span>
                                {resultClass && isExactPhrase(segment.content, searchQuery) && <span class={styles.exactPhraseBadge}>Exact phrase</span>}
                            </div>
                                  <pre class={styles.toolBody}>{highlightedSearchText(parsedContextOpen ? segment.content : searchExcerpt(segment.content, searchTerms, searchQuery), highlightTerms, searchQuery)}</pre>
                          </div>
                        )
                      }
                        if (segment.role === 'tool_result') {
                          return (
                            <div class={clsx(styles.toolBlock, resultClass, targetClass)} {...resultProps}>
                              <div class={styles.toolHeader} style={{ cursor: 'default' }}>
                                <Code size={12} />
                                  <span>Tool Result: {highlightedSearchText(segment.toolName || 'unknown', highlightTerms)}</span>
                                  {resultClass && isExactPhrase(segment.content, searchQuery) && <span class={styles.exactPhraseBadge}>Exact phrase</span>}
                              </div>
                                <pre class={styles.toolBody}>{highlightedSearchText(parsedContextOpen ? segment.content : searchExcerpt(segment.content, searchTerms, searchQuery), highlightTerms, searchQuery)}</pre>
                            </div>
                          )
                        }
                      return (
                          <div class={clsx(styles.segment, sessionStyles.segment, sessionStyles[segment.role], resultClass, targetClass)} {...resultProps}>
                          <div class={sessionStyles.segmentHeader}>
                            {segment.role === 'user' ? <><User size={12} /> User</> :
                             segment.role === 'thinking' ? <><Bot size={12} /> Thinking</> :
                             <><Bot size={12} /> Assistant</>}
                              {resultClass && isExactPhrase(segment.content, searchQuery) && <span class={styles.exactPhraseBadge}>Exact phrase</span>}
                          </div>
                            {searchTerms.length > 0 ? (
                                  <div class={sessionStyles.segmentContent}>{highlightedSearchText(parsedContextOpen ? segment.content : searchExcerpt(segment.content, searchTerms, searchQuery), highlightTerms, searchQuery)}</div>
                            ) : parsedHtml.has(segment.content) ? (
                              <div
                                class={clsx('khef-content', sessionStyles.segmentContent, sessionStyles.segmentMarkdown)}
                                dangerouslySetInnerHTML={{ __html: parsedHtml.get(segment.content)! }}
                              />
                            ) : (
                              <div class={sessionStyles.segmentContent}>{segment.content}</div>
                            )}
                        </div>
                      )
                    }}
                  />
                ) : rawLoading ? (
                  <LoadingMessage stableKey={focusedSessionId || 'raw'} />
                ) : (
                  <>
                  {rawSource === 'backup' && (
                    <ArchiveBadge class={styles.archiveBadge} />
                  )}
                  <VirtualList
                      items={displayedRawEntries}
                    containerRef={conversationRef}
                    estimateHeight={140}
                      identity={`${focusedSessionId}-raw-${rawContextOpen ? 'context' : 'matches'}`}
                      getItemKey={(entry) => getRawEntryKey(entry, rawEntries.indexOf(entry))}
                      scrollToKey={rawContextOpen ? searchContextTarget?.key : null}
                    renderItem={(entry, i) => {
                      const blocks: SessionContentBlock[] = typeof entry.message?.content === 'string'
                        ? [{ type: 'text', text: entry.message.content }]
                        : (entry.message?.content || [])
                        const entryKey = getRawEntryKey(entry, rawEntries.indexOf(entry))

                        if (searchTerms.length > 0 && !rawContextOpen) return (
                          <div
                            class={clsx(styles.segment, sessionStyles.segment, sessionStyles[entry.type] || '', styles.searchResultClickable)}
                            onClick={() => setSearchContextTarget({ viewMode: 'raw', key: entryKey })}
                          >
                              <div class={sessionStyles.segmentHeader}>{entry.type === 'user' ? 'User' : 'Assistant'}{isExactPhrase(rawEntrySearchText(entry, showThinking, showTools), searchQuery) && <span class={styles.exactPhraseBadge}>Exact phrase</span>}</div>
                              <div class={sessionStyles.segmentContent}>{highlightedSearchText(searchExcerpt(rawEntrySearchText(entry, showThinking, showTools), searchTerms, searchQuery), highlightTerms, searchQuery)}</div>
                          </div>
                        )

                      return (
                          <div key={entryKey} class={clsx(styles.segment, sessionStyles.segment, sessionStyles[entry.type] || '', rawContextOpen && searchContextTarget?.key === entryKey && styles.searchContextTarget)}>
                          <div class={sessionStyles.segmentHeader}>
                            {entry.type === 'user' ? <><User size={12} /> <span>User</span></> : <><Bot size={12} /> <span>Assistant</span></>}
                            {entry.message?.model && <span class={styles.modelBadge}>{entry.message.model}</span>}
                          </div>
                          {blocks.map((block, bi) => {
                            const blockKey = getRawBlockKey(entry, i, block, bi)

                            if (block.type === 'text' && block.text) {
                                return <div key={blockKey} class={sessionStyles.segmentContent}>{highlightedSearchText(block.text, highlightTerms, searchQuery)}</div>
                            }

                            if (block.type === 'thinking' && block.thinking) {
                              if (!showThinking) return null
                              return (
                                <div key={blockKey} class={`${styles.segment} ${sessionStyles.segment} ${sessionStyles.thinking}`} style={{ marginTop: '4px' }}>
                                  <div class={sessionStyles.segmentHeader}><Bot size={12} /> <span>Thinking</span></div>
                                    <div class={sessionStyles.segmentContent}>{highlightedSearchText(block.thinking, highlightTerms, searchQuery)}</div>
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
                                      <span>Tool: {highlightedSearchText(block.name || 'unknown', highlightTerms)}</span>
                                  </button>
                                  {isExpanded && (
                                      <pre class={styles.toolBody}>{highlightedSearchText(block.input ? JSON.stringify(block.input, null, 2) : '(no input)', highlightTerms, searchQuery)}</pre>
                                  )}
                                </div>
                              )
                            }

                            if (block.type === 'tool_result') {
                              if (!showTools) return null
                              const isExpanded = allExpanded !== null ? allExpanded : toggledBlocks.has(blockKey)
                              const resultStr = typeof block.content === 'string'
                                ? block.content
                                : block.content ? JSON.stringify(block.content, null, 2) : '(no result)'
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
                                      <pre class={styles.toolBody}>{highlightedSearchText(resultStr, highlightTerms, searchQuery)}</pre>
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
                  </>
                )}
              </div>

              {isActiveSession && viewMode !== 'terminal' && focusedSession && (
                <ChatInput
                  onSend={handleSendMessage}
                  sending={isSending || isBroadcasting}
                  placeholder={broadcastMode
                    ? `Broadcast to all active sessions... (Cmd+Enter)`
                    : `Send to ${focusedSession.nickname || focusedMember?.nickname || 'session'}... (Cmd+Enter)`}
                  broadcastMode={broadcastMode}
                  onBroadcastToggle={setBroadcastMode}
                />
              )}

              {!isActiveSession && focusedMember?.resumable && (
                <div class={styles.inactiveBanner}>
                  Session is inactive but resumable.
                  <button class={styles.resumeLink} onClick={() => {
                    navigator.clipboard.writeText(`claude --resume ${focusedSessionId}`)
                    showToast('Resume command copied')
                  }}>
                    Copy resume command
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Add Session Modal */}
      {showAddModal && (
        <div class={styles.modalOverlay} onClick={(e) => { if (e.target === e.currentTarget) setShowAddModal(false) }}>
          <div class={styles.modal}>
            <h2 class={styles.modalTitle}>Add Session to Team</h2>
            <input
              class={styles.modalSearch}
              placeholder="Search sessions..."
              value={addSearch}
              onInput={(e) => setAddSearch((e.target as HTMLInputElement).value)}
              autoFocus
            />
            <div class={styles.modalResults}>
              {addLoading && addResults.length === 0 && <p class={styles.modalLoading}>Searching...</p>}
              {addResults.filter(session => !members.some(m => m.session_id === session.id)).map(session => {
                return (
                  <div key={session.id} class={styles.modalResult}>
                    <div class={styles.modalResultInfo}>
                      <span class={styles.modalResultName}>{session.nickname || session.id.slice(0, 8)}</span>
                      {session.summary && <span class={styles.modalResultSummary}>{session.summary}</span>}
                    </div>
                    <button
                      class={styles.modalAddBtn}
                      onClick={() => handleAddSession(session.id)}
                    >
                      Add
                    </button>
                  </div>
                )
              })}
              {!addLoading && addSearch.length >= 2 && addResults.length === 0 && (
                <p class={styles.modalLoading}>No sessions found</p>
              )}
            </div>
            <button class={styles.modalClose} onClick={() => setShowAddModal(false)}>Close</button>
          </div>
        </div>
      )}

      {showDeleteConfirm && (
        <ConfirmModal
          title="Delete Team"
          message="Delete this team? Sessions will not be affected."
          confirmLabel="Delete"
          variant="danger"
          onConfirm={handleDelete}
          onCancel={() => setShowDeleteConfirm(false)}
        />
      )}

      {contextMenu && (
        <TeamCardContextMenu
          member={contextMenu.member}
          isLead={contextMenu.member.session_id === team.lead_session_id}
          savingLead={savingLead}
          onChangeLead={changeLead}
          position={contextMenu.position}
          onClose={() => setContextMenu(null)}
          onViewSession={(sessionId) => {
            window.open(`/sessions/${sessionId}`, '_blank')
          }}
          onCopyId={(text) => {
            navigator.clipboard.writeText(text)
            showToast('UUID copied')
          }}
          onCopyResume={(sessionId) => {
            navigator.clipboard.writeText(`claude --resume ${sessionId}`)
            showToast('Resume command copied')
          }}
          onRemove={(sessionId) => handleRemoveMember(sessionId)}
        />
      )}
        {chunkMenu && focusedSessionId && (
          <SessionContextMenu
            sessionId={chunkMenu.chunkId}
            copyValue={`chunk ${chunkMenu.chunkId}`}
            copyLabel="Copy chunk reference"
            copyText={chunkMenu.text}
            position={chunkMenu.position}
            onClose={() => setChunkMenu(null)}
            onShowToast={showToast}
            onSaveToMemory={(text) => { void openSaveToMemory(text).catch(() => showToast('Could not load projects')) }}
            onReplyWithMessage={isActiveSession ? (text) => {
              const initial = chunkReplyContent(text)
              setReplyDraft({ initial, content: initial })
            } : undefined}
          />
        )}
        {replyDraft && (
          <div
            class={sessionStyles.modalOverlay}
            role="dialog"
            aria-modal="true"
            aria-labelledby="team-chunk-reply-title"
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault()
                event.stopPropagation()
                if (!sendingReply) setReplyDraft(null)
              } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                event.preventDefault()
                void sendChunkReply()
              }
            }}
          >
            <form class={`${sessionStyles.modal} ${sessionStyles.replyModal}`} onSubmit={(event) => { event.preventDefault(); void sendChunkReply() }}>
              <h3 id="team-chunk-reply-title" class={sessionStyles.modalTitle}>Reply with message</h3>
              <div class={`${sessionStyles.modalField} ${sessionStyles.replyField}`}>
                <label class={sessionStyles.modalLabel} for="team-chunk-reply-content">Message</label>
                <textarea id="team-chunk-reply-content" ref={replyInputRef} class={`${sessionStyles.modalTextarea} ${sessionStyles.replyTextarea}`} value={replyDraft.content} onInput={(event) => setReplyDraft(current => current && ({ ...current, content: (event.target as HTMLTextAreaElement).value }))} disabled={sendingReply} />
                  <p class={sessionStyles.modalSummaryNote}>Add your reply below the chunk text. Cmd+Enter sends.</p>
              </div>
              <div class={sessionStyles.modalActions}>
                <button type="button" class={sessionStyles.modalCancel} onClick={() => setReplyDraft(null)} disabled={sendingReply}>Cancel</button>
                <button type="submit" class={sessionStyles.modalConfirm} disabled={sendingReply || replyDraft.content.trim() === replyDraft.initial.trim()}>{sendingReply ? 'Sending…' : 'Send message'}</button>
              </div>
            </form>
          </div>
        )}
        {memoryDraft && (
          <div class={sessionStyles.modalOverlay} role="dialog" aria-modal="true" aria-labelledby="team-save-memory-title">
            <form class={`${sessionStyles.modal} ${sessionStyles.memoryModal}`} onSubmit={(event) => { event.preventDefault(); void saveChunkMemory() }}>
              <h3 id="team-save-memory-title" class={sessionStyles.modalTitle}>Save to memory</h3>
              <div class={sessionStyles.modalField}>
                <label class={sessionStyles.modalLabel} for="team-memory-project">Project</label>
                <select id="team-memory-project" class={sessionStyles.modalSelect} value={memoryDraft.projectId} onChange={(event) => setMemoryDraft(current => current && ({ ...current, projectId: (event.target as HTMLSelectElement).value }))}>
                  {memoryProjects.map(project => <option key={project.id} value={project.id}>{project.display_name || project.name}</option>)}
                </select>
              </div>
              <div class={sessionStyles.modalField}>
                <label class={sessionStyles.modalLabel} for="team-memory-title">Title</label>
                <input id="team-memory-title" class={sessionStyles.modalInput} value={memoryDraft.title} onInput={(event) => setMemoryDraft(current => current && ({ ...current, title: (event.target as HTMLInputElement).value }))} autoFocus />
              </div>
              <div class={sessionStyles.modalField}>
                <label class={sessionStyles.modalLabel} for="team-memory-content">Content</label>
                <textarea id="team-memory-content" class={sessionStyles.modalTextarea} value={memoryDraft.text} onInput={(event) => setMemoryDraft(current => current && ({ ...current, text: (event.target as HTMLTextAreaElement).value }))} />
              </div>
              <div class={sessionStyles.modalActions}>
                <button type="button" class={sessionStyles.modalCancel} onClick={() => setMemoryDraft(null)} disabled={savingMemory}>Cancel</button>
                <button type="submit" class={sessionStyles.modalConfirm} disabled={savingMemory || !memoryDraft.projectId || !memoryDraft.title.trim() || !memoryDraft.text.trim()}>{savingMemory ? 'Saving…' : 'Save'}</button>
              </div>
            </form>
          </div>
        )}
    </div>
  )
}

/* ─── Context Menu ─── */

interface TeamCardContextMenuProps {
  isLead: boolean
  savingLead: boolean
  onChangeLead: (sessionId: string | null) => void
  member: SessionTeamMember
  position: { x: number; y: number }
  onClose: () => void
  onViewSession: (sessionId: string) => void
  onCopyId: (text: string) => void
  onCopyResume: (sessionId: string) => void
  onRemove: (sessionId: string) => void
}

function TeamCardContextMenu({ member, isLead, savingLead, onChangeLead, position, onClose, onViewSession, onCopyId, onCopyResume, onRemove }: TeamCardContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const handleClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) onClose()
    }
    const timer = setTimeout(() => document.addEventListener('click', handleClick), 0)
    return () => { clearTimeout(timer); document.removeEventListener('click', handleClick) }
  }, [onClose])

  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    document.addEventListener('keydown', handleKey)
    return () => document.removeEventListener('keydown', handleKey)
  }, [onClose])

  useLayoutEffect(() => {
    const menu = menuRef.current
    if (!menu) return
    const pad = 8
    menu.style.left = Math.max(pad, Math.min(position.x, window.innerWidth - menu.offsetWidth - pad)) + 'px'
    menu.style.top = Math.max(pad, Math.min(position.y, window.innerHeight - menu.offsetHeight - pad)) + 'px'
    menu.querySelector('button')?.focus({ preventScroll: true })
  }, [position])

  return (
    <div
      ref={menuRef}
      class={styles.ctxMenu}
      style={{ left: position.x, top: position.y }}
      onClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <button class={styles.ctxItem} onClick={() => { onViewSession(member.session_id); onClose() }}>
        <ExternalLink size={13} /> View Session
      </button>
      <button class={styles.ctxItem} onClick={() => { onCopyId(member.session_id); onClose() }}>
        <Copy size={13} /> Copy UUID
      </button>
      {member.resumable && (
        <button class={styles.ctxItem} onClick={() => { onCopyResume(member.session_id); onClose() }}>
          <Play size={13} /> Copy Resume Command
        </button>
      )}
      <button class={styles.ctxItem} disabled={savingLead} onClick={() => { onChangeLead(isLead ? null : member.session_id); onClose() }}>
        <Crown size={13} /> {isLead ? 'Clear team lead' : 'Make Lead'}
      </button>
      <div class={styles.ctxDivider} />
      <button class={clsx(styles.ctxItem, styles.ctxItemDanger)} onClick={() => { onRemove(member.session_id); onClose() }}>
        <Trash2 size={13} /> Remove from Team
      </button>
    </div>
  )
}
