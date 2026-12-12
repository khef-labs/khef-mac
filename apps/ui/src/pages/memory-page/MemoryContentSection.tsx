import { selectionPosition } from './selectionPosition'
import type { RefObject } from 'preact'
import { useLayoutEffect, useMemo, useRef } from 'preact/hooks'
import { BookOpen, Copy, Pencil, Search, X, ImagePlus, ListTree, MessageSquareText, Send, Save } from 'lucide-preact'
import { SpeechControls } from '../../components/shared/SpeechControls'
import { ContentStyleMenu } from './ContentStyleMenu'
import clsx from 'clsx'
import { CodeEditor } from '../../components/editor'
import { SpreadsheetViewer } from '../../components/csv/SpreadsheetViewer'
import { VideoPlayer } from '../../components/video/VideoPlayer'
import { CanvasViewer, type CanvasSpeechReader } from '../../components/canvas/CanvasViewer'
import { CANVAS_TYPES, extractVideoUrl } from './lib'
import type { useContentSearch } from './useContentSearch'
import type { useMemoryContentRenderer } from './useMemoryContentRenderer'
import type { useMemoryContentEditor } from './useMemoryContentEditor'
import type { useComments } from '../../hooks/useComments'
import type { useSpeechSynthesis } from '../../hooks/useSpeechSynthesis'
import { prepareSpeechText } from '../../hooks/useSpeechSynthesis'
import { speechStartForElement } from '../../lib/speech-ranges'
import type { Memory } from '../../types'
import styles from '../MemoryPage.module.css'

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function highlightSearchMatches(
  html: string,
  content: string,
  results: ReturnType<typeof useContentSearch>['contentSearchResults'],
  className: string,
): string {
  if (!html || !results || typeof DOMParser === 'undefined') return html

  const terms = Array.from(new Set(
    results.sections.flatMap((section) =>
        section.hits
          .filter((hit) => hit.source !== 'semantic')
          .map((hit) => content.slice(hit.match_start, hit.match_end))
    )
      .map((term) => term.trim())
      .filter(Boolean)
  )).sort((a, b) => b.length - a.length)

  if (terms.length === 0) return html

  const pattern = new RegExp(terms.map(escapeRegExp).join('|'), 'giu')
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html')
  const nodes: Text[] = []
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT)

  while (walker.nextNode()) {
    const node = walker.currentNode as Text
    const parent = node.parentElement
    if (!parent || parent.closest('script, style, svg, mark')) continue
    pattern.lastIndex = 0
    if (pattern.test(node.data)) nodes.push(node)
  }

  for (const node of nodes) {
    const fragment = doc.createDocumentFragment()
    let cursor = 0
    pattern.lastIndex = 0

    for (const match of node.data.matchAll(pattern)) {
      const start = match.index ?? 0
      if (start > cursor) fragment.append(node.data.slice(cursor, start))
      const mark = doc.createElement('mark')
      mark.className = className
      mark.dataset.memorySearchMatch = 'true'
      mark.textContent = match[0]
      fragment.append(mark)
      cursor = start + match[0].length
    }

    if (cursor < node.data.length) fragment.append(node.data.slice(cursor))
    node.replaceWith(fragment)
  }

  return doc.body.innerHTML
}

interface Props {
  memory: Memory
  isEditingContent: boolean
  editContent: string
  setEditContent: (v: string) => void
  contentMode: 'edit' | 'preview'
  setContentMode: (v: 'edit' | 'preview') => void
  csvViewMode: 'table' | 'raw'
  setCsvViewMode: (v: 'table' | 'raw') => void
  contentRef: RefObject<HTMLDivElement>
  isViewingHistoricalSnapshot: boolean
  loadingMessage: string
  isSaving: boolean
  snapshotsData: { current_snapshot: number; total: number; snapshots: any[] } | null
  handleCreateSnapshot: () => void
  isCreatingSnapshot: boolean
  onCloneMemory: () => void | Promise<void>
  isCloningMemory: boolean
  // Hook objects
  editor: ReturnType<typeof useMemoryContentEditor>
  renderer: ReturnType<typeof useMemoryContentRenderer>
  contentSearch: ReturnType<typeof useContentSearch>
  tts: ReturnType<typeof useSpeechSynthesis>
  comments: ReturnType<typeof useComments>
  // Inline comment state
  floatingButtonPos: { x: number; y: number } | null
  setFloatingButtonPos: (v: { x: number; y: number } | null) => void
  inlineCommentPos: { x: number; y: number } | null
  setInlineCommentPos: (v: { x: number; y: number } | null) => void
  inlineCommentInput: string
  setInlineCommentInput: (v: string) => void
  inlineCommentOpenRef: { current: boolean }
  isSubmittingInline: boolean
  handleInlineSubmit: () => void
  // Actions
  setShowDiscardContentConfirm: (v: boolean) => void
  onMemoryChange?: (next: Memory) => void
  onCanvasNavigate: (direction: 'next' | 'prev') => void
  onOpenReading: () => void
  projectMetadata?: Record<string, string> | null
}

export function MemoryContentSection({
  memory,
  isEditingContent,
  editContent,
  setEditContent,
  contentMode,
  setContentMode,
  csvViewMode,
  setCsvViewMode,
  contentRef,
  isViewingHistoricalSnapshot,
  loadingMessage,
  isSaving,
  snapshotsData,
  handleCreateSnapshot,
  isCreatingSnapshot,
  onCloneMemory,
  isCloningMemory,
  editor,
  renderer,
  contentSearch,
  tts,
  comments,
  floatingButtonPos,
  setFloatingButtonPos,
  inlineCommentPos,
  setInlineCommentPos,
  inlineCommentInput,
  setInlineCommentInput,
  inlineCommentOpenRef,
  isSubmittingInline,
  handleInlineSubmit,
  setShowDiscardContentConfirm,
  onMemoryChange,
  onCanvasNavigate,
  onOpenReading,
  projectMetadata,
}: Props) {
  const boxRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const box = boxRef.current
    const pane = contentRef.current
    if (!box || !pane || !inlineCommentPos) return

    // Keep the editor inside the visible pane, including selections near its edges.
    const positionBox = () => {
      const bounds = pane.getBoundingClientRect()
      const originY = bounds.top + pane.clientTop - pane.scrollTop
      const visibleTop = Math.max(pane.scrollTop, -originY)
      const visibleBottom = Math.min(pane.scrollTop + pane.clientHeight, window.innerHeight - originY)
      const top = Math.max(visibleTop, Math.min(inlineCommentPos.y + 8, visibleBottom))
      box.style.top = top + 'px'
      // Percent translation tracks the box's new height in the same layout as the caret.
      box.style.transform = `translateY(clamp(${visibleTop - top}px, calc(${visibleBottom - top}px - 100%), 0px))`
      box.style.left = Math.max(pane.scrollLeft, Math.min(inlineCommentPos.x - box.offsetWidth / 2,
        pane.scrollLeft + pane.clientWidth - box.offsetWidth)) + 'px'
    }
    positionBox()
    box.querySelector('textarea')?.focus({ preventScroll: true })
    const observer = new ResizeObserver(positionBox)
    observer.observe(box)
    observer.observe(pane)
    return () => observer.disconnect()
  }, [inlineCommentPos, contentRef])

  const canvasSpeech = useRef<CanvasSpeechReader | null>(null)
  const renderedContentWithSearchMatches = useMemo(
    () => highlightSearchMatches(
      renderer.renderedContent,
      memory.content || '',
      contentSearch.contentSearchResults,
      styles.contentSearchMatch,
    ),
    [renderer.renderedContent, memory.content, contentSearch.contentSearchResults],
  )

  return (
    <div class={styles.sectionWrapper} data-testid="memory-page--content-section">
      <div class={clsx(styles.sectionHeader, isEditingContent && styles.sectionHeaderSticky)}>
        {isEditingContent ? (
          <span class={styles.editingBadge}>Editing</span>
        ) : (
          <span class={styles.sectionLabel}>Content</span>
        )}
        {isEditingContent && (
          <div class={styles.contentEditControls}>
            <button
              class={styles.editButton}
              onClick={() => renderer.setIsTocVisible((prev) => !prev)}
              disabled={!renderer.canShowToc}
              title={renderer.showToc ? 'Hide table of contents' : 'Show table of contents'}
            >
              <ListTree size={14} />
            </button>
            {memory?.type === 'video' ? (
              <button
                class={styles.uploadButton}
                onClick={() => editor.videoFileInputRef.current?.click()}
                disabled={editor.isUploading}
                title="Upload video file"
                type="button"
              >
                {editor.isUploading ? (
                  <span class={styles.uploadSpinner} />
                ) : (
                  <ImagePlus size={16} />
                )}
              </button>
            ) : (
              <button
                class={styles.uploadButton}
                onClick={() => editor.fileInputRef.current?.click()}
                disabled={editor.isUploading}
                title="Upload image"
                type="button"
              >
                {editor.isUploading ? (
                  <span class={styles.uploadSpinner} />
                ) : (
                  <ImagePlus size={16} />
                )}
              </button>
            )}
            <div class={styles.contentModeToggle} role="group" aria-label="Content view">
              <button
                class={clsx(
                  styles.toggleButton,
                  contentMode === 'edit' && styles.toggleButtonActive
                )}
                onClick={() => setContentMode('edit')}
                type="button"
              >
                Edit
              </button>
              <button
                class={clsx(
                  styles.toggleButton,
                  contentMode === 'preview' && styles.toggleButtonActive
                )}
                onClick={() => setContentMode('preview')}
                type="button"
              >
                Preview
              </button>
            </div>
          </div>
        )}
        {!isEditingContent && !isViewingHistoricalSnapshot && (
          <div class={styles.contentHeaderButtons}>
            {!CANVAS_TYPES.has(memory.type) && memory.type !== 'csv' && memory.type !== 'video' && (
              <button class={styles.editButton} type="button" onClick={onOpenReading} title="Open reading mode" aria-label="Open reading mode" data-testid="memory-page--read">
                <BookOpen size={15} />
              </button>
            )}
            {memory?.type === 'video' && (
              <button
                class={styles.editButton}
                onClick={() => editor.videoFileInputRef.current?.click()}
                disabled={editor.isUploading}
                title="Upload video file"
              >
                {editor.isUploading ? <span class={styles.uploadSpinner} /> : <ImagePlus size={14} />}
              </button>
            )}
            {memory?.type === 'csv' && (
              <div class={styles.contentModeToggle} role="group" aria-label="CSV view">
                <button
                  class={clsx(styles.toggleButton, csvViewMode === 'table' && styles.toggleButtonActive)}
                  onClick={() => setCsvViewMode('table')}
                  type="button"
                >
                  Table
                </button>
                <button
                  class={clsx(styles.toggleButton, csvViewMode === 'raw' && styles.toggleButtonActive)}
                  onClick={() => setCsvViewMode('raw')}
                  type="button"
                >
                  Raw
                </button>
              </div>
            )}
            <button
              class={clsx(styles.editButton, contentSearch.isContentSearchOpen && styles.editButtonActive)}
              onClick={contentSearch.isContentSearchOpen ? contentSearch.closeContentSearch : contentSearch.openContentSearch}
              title="Search within memory (Cmd+F)"
            >
              <Search size={14} />
            </button>
            <button
              class={styles.editButton}
              onClick={() => renderer.setIsTocVisible((prev) => !prev)}
              disabled={!renderer.canShowToc}
              title={renderer.showToc ? 'Hide table of contents' : 'Show table of contents'}
            >
              <ListTree size={14} />
            </button>
            <ContentStyleMenu
              memory={memory}
              current={renderer.contentStyle}
              projectMetadata={projectMetadata}
              onSaved={onMemoryChange}
              buttonClass={styles.editButton}
            />

            <SpeechControls
              tts={tts}
              onRead={() => CANVAS_TYPES.has(memory.type)
                ? tts.speak(canvasSpeech.current?.readText() ?? Promise.reject(new Error('The canvas is still loading.')), 'text')
                : tts.speak(memory?.content || '')}
              buttonClass={styles.editButton}
              activeButtonClass={styles.editButtonActive}
            />
            <button
              class={styles.editButton}
              onClick={onCloneMemory}
              disabled={isCloningMemory}
              title={isCloningMemory ? 'Cloning memory...' : 'Clone memory'}
              aria-label="Clone memory"
              type="button"
            >
              <Copy size={14} />
            </button>
            {!memory?.metadata?.['seed-path'] && (
              <button
                class={styles.editButton}
                onClick={editor.startEditingContent}
                disabled={editor.isContentEditingDisabled}
                title={editor.contentEditingDisabledReason || 'Edit content'}
              >
                <Pencil size={14} />
              </button>
            )}
            {snapshotsData && !memory?.metadata?.['seed-path'] && (
              <button
                class={styles.editButton}
                onClick={handleCreateSnapshot}
                disabled={isCreatingSnapshot}
                title="Save snapshot"
              >
                <Save size={14} />
              </button>
            )}
          </div>
        )}
      </div>
      {contentSearch.isContentSearchOpen && (
        <div class={styles.contentSearchBar}>
          <Search size={14} class={styles.contentSearchIcon} />
          <input
            ref={contentSearch.contentSearchInputRef}
            type="text"
            class={styles.contentSearchInput}
            placeholder="Search within this memory..."
            value={contentSearch.contentSearchQuery}
            onInput={(e) => contentSearch.setContentSearchQuery((e.target as HTMLInputElement).value)}
            onKeyDown={contentSearch.handleContentSearchKeyDown}
          />
          {contentSearch.isContentSearching && <span class={styles.contentSearchSpinner} />}
          {contentSearch.contentSearchResults && (
            <span class={styles.contentSearchCount}>
              {contentSearch.contentSearchResults.keyword_count ?? contentSearch.contentSearchResults.match_count} keyword
                {contentSearch.contentSearchResults.semantic_status === 'ready' && (
                  <> · {contentSearch.contentSearchResults.semantic_count ?? 0} semantic</>
                )}
                {contentSearch.contentSearchResults.semantic_status === 'indexing' && ' · semantic indexing'}
                {contentSearch.contentSearchResults.semantic_status === 'unavailable' && ' · semantic unavailable'}
            </span>
          )}
          <button class={styles.contentSearchClose} onClick={contentSearch.closeContentSearch} title="Close search">
            <X size={14} />
          </button>
        </div>
      )}
      {contentSearch.contentSearchResults && contentSearch.contentSearchResults.sections.length > 0 && (
        <div class={styles.contentSearchResults}>
            {contentSearch.contentSearchResults.semantic_status === 'indexing' && (
              <div class={styles.contentSearchStatus}>Semantic results are indexing. Keyword results are shown.</div>
            )}
            {contentSearch.contentSearchResults.semantic_status === 'unavailable' && (
              <div class={styles.contentSearchStatus}>Semantic search is temporarily unavailable. Keyword results are shown.</div>
            )}
            {!contentSearch.contentSearchResults.semantic_status && (
              <div class={styles.contentSearchStatus}>Semantic search is not available from this server yet. Keyword results are shown.</div>
            )}
          {contentSearch.contentSearchResults.sections.map((section) => (
            <div key={`${section.start}:${section.heading}`} class={styles.contentSearchSection}>
              <button
                class={styles.contentSearchSectionHeading}
                onClick={() => contentSearch.scrollToSearchResult(section, section.hits[0])}
                title={`Jump to "${section.heading}"`}
              >
                {section.heading}
              </button>
              {section.hits.map((hit, i) => (
                <button
                  key={i}
                  class={clsx(styles.contentSearchHit, hit.source === 'semantic' && styles.contentSearchHitSemantic)}
                  onClick={() => contentSearch.scrollToSearchResult(section, hit)}
                >
                  <span class={clsx(styles.contentSearchSource, hit.source === 'semantic' && styles.contentSearchSourceSemantic)}>
                    {hit.source === 'semantic' ? 'Semantic' : 'Keyword'}
                  </span>
                  <span dangerouslySetInnerHTML={{
                    __html: hit.excerpt
                      .replace(/&/g, '&amp;')
                      .replace(/</g, '&lt;')
                      .replace(/>/g, '&gt;')
                      .replace(/\*\*(.+?)\*\*/g, '<mark>$1</mark>')
                  }} />
                </button>
              ))}
            </div>
          ))}
        </div>
      )}
        {contentSearch.contentSearchResults && contentSearch.contentSearchResults.sections.length === 0 && contentSearch.contentSearchQuery.trim() && (
          <div class={styles.contentSearchNoResults}>
            {contentSearch.contentSearchResults.semantic_status === 'indexing'
              ? 'No keyword matches. Semantic results are indexing.'
              : contentSearch.contentSearchResults.semantic_status === 'unavailable'
                ? 'No keyword matches. Semantic search is temporarily unavailable.'
                : contentSearch.contentSearchResults.semantic_status === 'ready'
                  ? 'No matches found'
                  : 'No keyword matches. Semantic search is not available from this server yet.'}
          </div>
      )}
      <div class={clsx(
        styles.contentLayout,
        renderer.showToc && styles.contentLayoutWithToc,
        contentSearch.isContentSearchOpen && styles.contentLayoutWithSearch
      )}>
        {renderer.showToc && (
          <aside class={styles.tocPanel} aria-label="Table of contents">
            <div class={styles.tocTitle}>Contents</div>
            <ul class={styles.tocList}>
              {renderer.tocItems.map((item) => (
                <li key={item.id} class={styles.tocItem}>
                  <a
                    class={clsx(
                      styles.tocLink,
                      item.depth === 2 && styles.tocLinkDepth2,
                      item.depth === 3 && styles.tocLinkDepth3,
                      item.id === renderer.activeHeadingId && styles.tocLinkActive
                    )}
                    href={`#${item.id}`}
                    aria-current={item.id === renderer.activeHeadingId ? 'true' : undefined}
                    onClick={(e) => {
                      e.preventDefault()
                      renderer.handleTocClick(item.id)
                    }}
                  >
                    {item.text}
                  </a>
                </li>
              ))}
            </ul>
          </aside>
        )}
        <div
          ref={contentRef}
          class={clsx(
            styles.content,
            isEditingContent && styles.contentEditing,
            (renderer.showToc || contentSearch.isContentSearchOpen) && styles.contentScroll,
            !isEditingContent && !renderer.renderedContent && memory?.content && styles.contentLoadingContainer
          )}
          data-testid="memory-page--content"
        >
          {/* Hidden file input for file upload */}
          <input
            ref={editor.fileInputRef}
            type="file"
            accept="image/png,image/jpeg,image/gif,image/webp,application/pdf,text/csv,text/plain,.xlsx,.docx"
            onChange={editor.handleFileUpload}
            style={{ display: 'none' }}
          />
          {/* Hidden file input for video upload */}
          <input
            ref={editor.videoFileInputRef}
            type="file"
            accept="video/mp4,video/webm,video/quicktime,.mp4,.webm,.mov"
            onChange={editor.handleVideoUpload}
            style={{ display: 'none' }}
          />
          {isEditingContent && contentMode === 'edit' ? (
            <CodeEditor
              value={editContent}
              onChange={setEditContent}
              language="markdown"
              onSave={editor.saveContent}
              onScroll={renderer.setEditorTopLine}
              cursorTarget={renderer.editorCursorTarget}
              onPasteFile={editor.handlePasteFile}
              lineWrapping
              autoFocus
              className={styles.contentCodeEditor}
            />
        ) : isEditingContent && memory?.type === 'csv' ? (
            <SpreadsheetViewer
              content={editContent}
              onContentChange={setEditContent}
            />
        ) : isEditingContent ? (
          <div
            class={clsx(styles.contentMarkdown, styles.contentMarkdownPreview, renderer.contentStyleClass)}
            dangerouslySetInnerHTML={{ __html: renderer.renderedEditContent }}
          />
          ) : memory?.type === 'csv' && memory?.content ? (
            csvViewMode === 'table' ? (
              <SpreadsheetViewer content={memory.content} readOnly />
            ) : (
              <pre class={clsx(styles.contentMarkdown, renderer.contentStyleClass)} style={{ whiteSpace: 'pre-wrap', fontFamily: 'var(--font-mono)' }}>{memory.content}</pre>
            )
          ) : memory?.type === 'video' && memory?.content && extractVideoUrl(memory.content) ? (
            <>
              <VideoPlayer src={extractVideoUrl(memory.content)!} />
              {renderer.renderedContent && (
                <div
                  class={clsx(styles.contentMarkdown, renderer.contentStyleClass)}
                  dangerouslySetInnerHTML={{ __html: renderedContentWithSearchMatches }}
                />
              )}
            </>
          ) : memory?.type && CANVAS_TYPES.has(memory.type) && memory?.content ? (
              <CanvasViewer content={memory.content} sourceType={memory.metadata?.['external-source-type']} onPageNavigate={onCanvasNavigate} speechReaderRef={canvasSpeech} />
          ) : !renderer.renderedContent && memory?.content ? (
            <div class={styles.contentLoading}>
              <div class={styles.contentSpinner} />
              <span style={{ color: 'var(--muted)', fontSize: 'var(--text-sm)', marginTop: 'var(--space-2)' }}>{loadingMessage}</span>
            </div>
          ) : (
            <div
              class={clsx(styles.contentMarkdown, renderer.contentStyleClass)}
              dangerouslySetInnerHTML={{ __html: renderedContentWithSearchMatches }}
              data-testid="memory-page--content-markdown"
              onClick={(e) => {
                  if (!tts.isSpeaking || !memory?.content || (e.target as HTMLElement).closest('a,button,summary') || !window.getSelection()?.isCollapsed) return
                // Find the closest block-level element that was clicked
                const target = (e.target as HTMLElement).closest('p, h1, h2, h3, h4, h5, h6, li, blockquote, tr, pre')
                if (!target) return
                const snippet = target.textContent || ''
                if (snippet.trim().length < 5) return
                  const root = e.currentTarget as HTMLDivElement
                  const offset = speechStartForElement(root, target, prepareSpeechText(memory.content))
                  if (offset !== undefined) tts.speakFrom(memory.content, snippet, 'markdown', offset)
              }}
            />
          )}
          {/* Floating comment button on text selection */}
          {floatingButtonPos && !isEditingContent && !inlineCommentPos && (
            <button
              class={styles.floatingCommentButton}
              data-testid="comments--floating-button"
              style={{
                left: `${floatingButtonPos.x}px`,
                top: `${floatingButtonPos.y}px`,
              }}
              onMouseDown={(e) => {
                e.preventDefault()
                e.stopPropagation()
                const sel = window.getSelection()
                let posX = floatingButtonPos.x
                let posY = floatingButtonPos.y + 40
                if (sel && !sel.isCollapsed && contentRef.current) {
                  const anchor = selectionPosition(contentRef.current, sel.getRangeAt(0))
                  posX = anchor.x
                  posY = anchor.bottom
                }
                comments.captureSelection()
                setInlineCommentPos({ x: posX, y: posY })
                inlineCommentOpenRef.current = true
                setInlineCommentInput('')
                setFloatingButtonPos(null)
              }}
              title="Comment on selection (Alt+C)"
            >
              <MessageSquareText size={14} />
            </button>
          )}
          {/* Inline comment box at selection */}
          {inlineCommentPos && !isEditingContent && (
            <div
              class={styles.inlineCommentBox}
              data-testid="comments--inline-box"
              ref={boxRef}
              onMouseDown={(e) => e.stopPropagation()}
            >
              {comments.pendingAnchor && (
                <div class={styles.inlineAnchorPreview} data-testid="comments--inline-anchor-preview">
                  &ldquo;{comments.pendingAnchor.anchor_text!.length > 40
                    ? comments.pendingAnchor.anchor_text!.slice(0, 40) + '...'
                    : comments.pendingAnchor.anchor_text}&rdquo;
                </div>
              )}
              <div class={styles.commentInputRow}>
                <textarea
                  data-inline-comment-input
                  class={styles.commentTextarea}
                  placeholder="Add a comment..."
                  value={inlineCommentInput}
                  onInput={(e) =>
                    setInlineCommentInput((e.target as HTMLTextAreaElement).value)
                  }
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && (e.key === 's' || e.key === 'Enter')) {
                      e.preventDefault()
                      handleInlineSubmit()
                    }
                    if (e.key === 'Escape') {
                      e.preventDefault()
                      setInlineCommentPos(null)
                      inlineCommentOpenRef.current = false
                      setInlineCommentInput('')
                      comments.clearAnchor()
                    }
                  }}
                />
                <button
                  class={styles.submitCommentButton}
                  onClick={handleInlineSubmit}
                  disabled={isSubmittingInline || !inlineCommentInput.trim()}
                  title="Submit (Cmd+S)"
                  data-testid="comments--inline-submit"
                >
                  <Send size={14} />
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
      {isEditingContent && (
        <div class={styles.actionButtons}>
          <button
            class={styles.cancelButton}
            onClick={() => {
              if (editor.isContentDirty) {
                setShowDiscardContentConfirm(true)
              } else {
                editor.cancelEditingContent()
              }
            }}
            disabled={isSaving}
          >
            Cancel
          </button>
          <button
            class={styles.saveButton}
            onClick={editor.saveContent}
            disabled={isSaving}
          >
            {isSaving ? 'Saving...' : 'Save'}
          </button>
        </div>
      )}
    </div>
  )
}
