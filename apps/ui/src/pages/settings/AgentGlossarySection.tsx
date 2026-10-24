import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { Pencil } from 'lucide-preact'
import { getAgentContextGlossary, updateAgentContextGlossary } from '../../lib/api'
import { renderMarkdown } from '../../lib/markdown'
import { useRegisterDirtySection } from './DirtySectionsContext'
import styles from './SettingsShared.module.css'

function findScrollContainer(element: HTMLElement | null): HTMLElement | null {
  let current = element?.parentElement ?? null
  while (current) {
    const overflowY = window.getComputedStyle(current).overflowY
    if (overflowY === 'auto' || overflowY === 'scroll') return current
    current = current.parentElement
  }
  return document.scrollingElement as HTMLElement | null
}

function resizeEditorWithoutScrolling(editor: HTMLTextAreaElement): void {
  const scrollContainer = findScrollContainer(editor)
  const scrollTop = scrollContainer?.scrollTop ?? 0
  editor.style.height = 'auto'
  editor.style.height = `${editor.scrollHeight}px`
  if (scrollContainer) scrollContainer.scrollTop = scrollTop
}

export function AgentGlossarySection() {
  const [path, setPath] = useState('')
  const [content, setContent] = useState('')
  const [savedContent, setSavedContent] = useState('')
  const [isLoading, setIsLoading] = useState(true)
  const [isSaving, setIsSaving] = useState(false)
  const [isEditing, setIsEditing] = useState(false)
  const [renderedContent, setRenderedContent] = useState('')
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null)
  const sectionRef = useRef<HTMLDivElement>(null)
  const editorRef = useRef<HTMLTextAreaElement>(null)
  const pendingScrollRef = useRef<{ container: HTMLElement; top: number } | null>(null)
  const isDirty = content !== savedContent

  useRegisterDirtySection('agent-glossary', isDirty)

  useEffect(() => {
    getAgentContextGlossary()
      .then((glossary) => {
        setPath(glossary.path)
        setContent(glossary.content)
        setSavedContent(glossary.content)
      })
      .catch((error) => setMessage({ type: 'error', text: error.message || 'Failed to load glossary' }))
      .finally(() => setIsLoading(false))
  }, [])

  useEffect(() => {
    let active = true
    renderMarkdown(savedContent)
      .then((html) => {
        if (active) setRenderedContent(html)
      })
      .catch(() => {
        if (active) setRenderedContent(savedContent)
      })
    return () => {
      active = false
    }
  }, [savedContent])

  useLayoutEffect(() => {
    if (!isEditing || !editorRef.current) return
    resizeEditorWithoutScrolling(editorRef.current)
  }, [isEditing])

  useLayoutEffect(() => {
    const pending = pendingScrollRef.current
    if (!pending) return
    pending.container.scrollTop = pending.top
    pendingScrollRef.current = null
  }, [isEditing])

  const preserveScrollForModeChange = useCallback(() => {
    const container = findScrollContainer(sectionRef.current)
    if (container) pendingScrollRef.current = { container, top: container.scrollTop }
  }, [])

  const handleStartEdit = useCallback(() => {
    preserveScrollForModeChange()
    setContent(savedContent)
    setMessage(null)
    setIsEditing(true)
  }, [preserveScrollForModeChange, savedContent])

  const handleCancel = useCallback(() => {
    preserveScrollForModeChange()
    setContent(savedContent)
    setMessage(null)
    setIsEditing(false)
  }, [preserveScrollForModeChange, savedContent])

  const handleSave = useCallback(async () => {
    setIsSaving(true)
    setMessage(null)
    try {
      const glossary = await updateAgentContextGlossary(content)
      let nextRenderedContent: string
      try {
        nextRenderedContent = await renderMarkdown(glossary.content)
      } catch {
        nextRenderedContent = glossary.content
      }
      preserveScrollForModeChange()
      setPath(glossary.path)
      setContent(glossary.content)
      setSavedContent(glossary.content)
      setRenderedContent(nextRenderedContent)
      setIsEditing(false)
      setMessage({ type: 'success', text: 'Saved and refreshed Claude and Codex context.' })
    } catch (error: any) {
      setMessage({ type: 'error', text: error.message || 'Failed to save glossary' })
    } finally {
      setIsSaving(false)
    }
  }, [content, preserveScrollForModeChange])

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'e') {
        event.preventDefault()
        if (!isEditing && !isLoading) handleStartEdit()
        return
      }
      if (!isEditing) return
      if (event.key === 'Escape') {
        event.preventDefault()
        handleCancel()
      } else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        event.preventDefault()
        if (isDirty && !isSaving) handleSave()
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [handleCancel, handleSave, handleStartEdit, isDirty, isEditing, isLoading, isSaving])

  return (
    <div ref={sectionRef} class={styles.section}>
      <div class={styles.contextHeadingRow}>
        <p class={styles.description}>
          Shared terminology and shorthand for every project. Khef keeps this source in a
          neutral location and publishes it to both Claude and Codex.
        </p>
        {!isEditing && !isLoading && (
          <button
            type="button"
            class={styles.syncButton}
            onClick={handleStartEdit}
            title="Edit glossary (Cmd+E)"
          >
            <Pencil size={14} />
            Edit
          </button>
        )}
      </div>
      {path && <div class={styles.readOnlyValue}>{path}</div>}
      {isLoading ? (
        <div class={styles.description}>Loading glossary...</div>
      ) : isEditing ? (
        <textarea
          ref={editorRef}
          class={styles.contextEditor}
          value={content}
          onInput={(event) => {
            resizeEditorWithoutScrolling(event.currentTarget)
            setContent(event.currentTarget.value)
          }}
          aria-label="Glossary content"
          spellcheck={false}
          autofocus
        />
      ) : (
        <div
          class={styles.contextPreview}
          data-testid="agent-glossary-preview"
          dangerouslySetInnerHTML={{ __html: renderedContent }}
        />
      )}
      {isEditing && (
        <div class={styles.actions}>
          <button
            type="button"
            class={styles.saveButton}
            onClick={handleSave}
            disabled={isSaving || !isDirty}
          >
            {isSaving ? 'Saving...' : 'Save Glossary'}
          </button>
          <button type="button" class={styles.syncButton} onClick={handleCancel} disabled={isSaving}>
            Cancel
          </button>
          {isDirty && <span class={styles.shortcutHint}>Unsaved changes</span>}
        </div>
      )}
      {message && <div class={message.type === 'success' ? styles.success : styles.error}>{message.text}</div>}
    </div>
  )
}
