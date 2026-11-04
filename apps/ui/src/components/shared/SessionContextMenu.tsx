import { useEffect, useRef } from 'preact/hooks'
import { Copy, Sparkles, ExternalLink, Terminal, EyeOff, Save, MessageSquareText, AlignLeft, Minimize2 } from 'lucide-preact'
import styles from './MemoryContextMenu.module.css'

interface SessionContextMenuProps {
  sessionId: string
  copyValue?: string
  copyLabel?: string
  copyText?: string
  nickname?: string
  position: { x: number; y: number }
  onClose: () => void
  onShowToast?: (message: string) => void
  onSummarize?: (sessionId: string) => void
  onSummarizeCompactLoad?: (sessionId: string) => void
  summaryDisabled?: boolean
  /** Disables both summary actions and is shown under them, e.g. when nothing is new. */
  summaryUnavailableReason?: string
  compactDisabled?: boolean
  compactReason?: string
  onDescribe?: (sessionId: string) => void
  onOpen?: (sessionId: string) => void
  onCopyResume?: (sessionId: string) => void
  onRemove?: (sessionId: string) => void
  onSaveToMemory?: (text: string) => void
  onReplyWithMessage?: (text: string) => void
}

export function SessionContextMenu({
  sessionId,
  copyValue,
  copyLabel = 'Copy UUID',
  copyText,
  position,
  onClose,
  onShowToast,
  onDescribe,
  onSummarize,
  onSummarizeCompactLoad,
  summaryDisabled,
  summaryUnavailableReason,
  compactDisabled,
  compactReason,
  onOpen,
  onCopyResume,
  onRemove,
  onSaveToMemory,
  onReplyWithMessage,
}: SessionContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null)

  const copyId = async () => {
    try {
      await navigator.clipboard.writeText(copyValue ?? sessionId)
      onShowToast?.(copyValue ? 'Reference copied' : 'UUID copied')
      onClose()
    } catch (err) {
      console.error('Failed to copy:', err)
    }
  }

  const copySegmentText = async () => {
    if (copyText === undefined) return
    try {
      await navigator.clipboard.writeText(copyText)
      onShowToast?.('Text copied')
      onClose()
    } catch (err) {
      console.error('Failed to copy:', err)
    }
  }

  // Close on outside click
  useEffect(() => {
    const handleClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose()
      }
    }
    const timer = setTimeout(() => {
      document.addEventListener('click', handleClick)
    }, 0)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('click', handleClick)
    }
  }, [onClose])

  // Close on Escape
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [onClose])

  // Close on scroll
  useEffect(() => {
    const handleScroll = (event: Event) => {
      if (menuRef.current && event.target instanceof Node && menuRef.current.contains(event.target)) {
        return
      }
      onClose()
    }
    window.addEventListener('scroll', handleScroll, true)
    return () => window.removeEventListener('scroll', handleScroll, true)
  }, [onClose])

  // Clamp position to viewport
  const getClampedPosition = () => {
    const menuWidth = onSummarize ? 290 : 220
    const itemCount = 1 +
      (copyText !== undefined ? 1 : 0) +
      (copyText !== undefined && onReplyWithMessage ? 1 : 0) +
      (copyText !== undefined && onSaveToMemory ? 1 : 0) +
      (onSummarize ? 1 : 0) +
      (onSummarizeCompactLoad ? 1 : 0) +
      (onSummarize && summaryUnavailableReason ? 1 : 0) +
      (onDescribe ? 1 : 0) +
      (onOpen ? 1 : 0) +
      (onCopyResume ? 1 : 0) +
      (onRemove ? 1 : 0)
    const menuHeight = itemCount * 36 + 16
    const padding = 8

    let x = position.x
    let y = position.y

    if (typeof window !== 'undefined') {
      const maxX = window.innerWidth - menuWidth - padding
      const maxY = window.innerHeight - menuHeight - padding

      if (x > maxX) x = maxX
      if (y > maxY) y = maxY
      if (x < padding) x = padding
      if (y < padding) y = padding
    }

    return { x, y }
  }

  const clampedPosition = getClampedPosition()

  return (
    <div
      ref={menuRef}
      class={styles.menu}
      style={{ left: `${clampedPosition.x}px`, top: `${clampedPosition.y}px`, ...(onSummarize ? { width: '290px', maxWidth: 'calc(100vw - 16px)' } : {}) }}
      onClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {onOpen && (
        <button
          type="button"
          class={styles.menuItem}
          onClick={() => {
            onOpen(sessionId)
            onClose()
          }}
        >
          <span>Open session page</span>
          <ExternalLink size={14} class={styles.copyIcon} />
        </button>
      )}
      {onDescribe && (
        <button
          type="button"
          class={styles.menuItem}
          onClick={() => {
            onDescribe(sessionId)
            onClose()
          }}
        >
          <span>Describe</span>
          <Sparkles size={14} class={styles.copyIcon} />
        </button>
      )}
      {onSummarize && (
        <button type="button" class={styles.menuItem} disabled={summaryDisabled || !!summaryUnavailableReason}
          title={summaryUnavailableReason}
          onClick={() => { onSummarize(sessionId); onClose() }}>
          <span>Summarize</span><AlignLeft size={14} class={styles.copyIcon} />
        </button>
      )}
      {onSummarizeCompactLoad && (
        <button type="button" class={styles.menuItem} disabled={summaryDisabled || compactDisabled || !!summaryUnavailableReason}
          title={summaryUnavailableReason || compactReason}
          onClick={() => { onSummarizeCompactLoad(sessionId); onClose() }}>
          <span>Summarize + Compact + Load</span><Minimize2 size={14} class={styles.copyIcon} />
        </button>
      )}
      {onSummarize && summaryUnavailableReason && (
        <div class={styles.menuHint} data-testid="summary-unavailable-hint">{summaryUnavailableReason}</div>
      )}
      {copyText !== undefined && (
        <button
          type="button"
          class={styles.menuItem}
          onClick={copySegmentText}
        >
          <span>Copy text</span>
          <Copy size={14} class={styles.copyIcon} />
        </button>
      )}
      {copyText !== undefined && onSaveToMemory && (
        <button
          type="button"
          class={styles.menuItem}
          onClick={() => {
            onSaveToMemory(copyText)
            onClose()
          }}
        >
          <span>Save to memory</span>
          <Save size={14} class={styles.copyIcon} />
        </button>
      )}
      {copyText !== undefined && onReplyWithMessage && (
        <button
          type="button"
          class={styles.menuItem}
          onClick={() => {
            onReplyWithMessage(copyText)
            onClose()
          }}
        >
          <span>Reply with message</span>
          <MessageSquareText size={14} class={styles.copyIcon} />
        </button>
      )}
      <button
        type="button"
        class={styles.menuItem}
        onClick={copyId}
      >
        <span>{copyLabel}</span>
        <Copy size={14} class={styles.copyIcon} />
      </button>
      {onCopyResume && (
        <button
          type="button"
          class={styles.menuItem}
          onClick={() => {
            onCopyResume(sessionId)
            onClose()
          }}
        >
          <span>Copy resume command</span>
          <Terminal size={14} class={styles.copyIcon} />
        </button>
      )}
      {onRemove && (
        <button
          type="button"
          class={styles.menuItem}
          onClick={() => {
            onRemove(sessionId)
            onClose()
          }}
        >
          <span>Remove from sidebar</span>
          <EyeOff size={14} class={styles.copyIcon} />
        </button>
      )}
    </div>
  )
}
