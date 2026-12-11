import type { ComponentChildren } from 'preact'
import { createPortal } from 'preact/compat'
import { useCallback, useEffect, useId, useRef, useState } from 'preact/hooks'
import { Info } from 'lucide-preact'
import styles from './InfoPopover.module.css'

interface InfoPopoverProps {
  /** Accessible name for the trigger, e.g. "Context window breakdown". */
  label: string
  /** Popover body. */
  children: ComponentChildren
  /** Which edge of the trigger the popover aligns to. Default `end` (right edges line up). */
  align?: 'start' | 'end'
  /** Trigger icon size in px. Default 12. */
  size?: number
  testId?: string
}

const GAP_PX = 8

/**
 * Small info icon that reveals a styled popover on hover or keyboard focus.
 * Replaces native `title` tooltips where the content deserves layout (rows,
 * bars, emphasis).
 *
 * The popover is portalled to `document.body` and `position: fixed`, placed
 * from the trigger's screen rectangle when it opens. That escapes both
 * `overflow: hidden` ancestors and ancestor stacking contexts (a z-index inside
 * a collapsed panel would otherwise paint under later page content). It is
 * display-only: pointer events pass through it and it closes when the pointer
 * leaves the trigger.
 */
export function InfoPopover({ label, children, align = 'end', size = 12, testId }: InfoPopoverProps) {
  const tooltipId = useId()
  const triggerRef = useRef<HTMLButtonElement>(null)
  const [pos, setPos] = useState<{ top: number; left?: number; right?: number } | null>(null)
  // `shown` lags `pos` by one frame so the mount-then-class-flip transition plays.
  const [shown, setShown] = useState(false)

  const open = useCallback(() => {
    const rect = triggerRef.current?.getBoundingClientRect()
    if (!rect) return
    const top = rect.bottom + GAP_PX
    setPos(align === 'start'
      ? { top, left: Math.max(0, Math.min(rect.left, window.innerWidth - 320)) }
      : { top, right: Math.max(0, window.innerWidth - rect.right) })
  }, [align])

  const close = useCallback(() => setPos(null), [])

  useEffect(() => {
    if (!pos) {
      setShown(false)
      return
    }
    const id = requestAnimationFrame(() => setShown(true))
    return () => cancelAnimationFrame(id)
  }, [pos])

  useEffect(() => {
    if (!pos) return
    const dismiss = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close()
    }
    const outside = (event: PointerEvent) => {
      if (!triggerRef.current?.contains(event.target as Node)) close()
    }
    document.addEventListener('keydown', dismiss)
    document.addEventListener('pointerdown', outside)
    return () => {
      document.removeEventListener('keydown', dismiss)
      document.removeEventListener('pointerdown', outside)
    }
  }, [pos, close])

  return (
    <span class={styles.wrap} data-testid={testId} onMouseEnter={open} onMouseLeave={close}>
      <button
        ref={triggerRef}
        type="button"
        class={styles.trigger}
        aria-label={label}
        // An empty title suppresses native tooltips inherited from titled
        // ancestors, so only the popover shows on hover.
        title=""
        aria-expanded={pos !== null}
        aria-describedby={pos ? tooltipId : undefined}
        onClick={open}
        onFocus={open}
        onBlur={close}
      >
        <Info size={size} />
      </button>
      {pos && createPortal(
        <div
          class={`${styles.popover}${shown ? ` ${styles.open}` : ''}`}
          id={tooltipId}
          role="tooltip"
          data-testid={testId ? `${testId}-popover` : undefined}
          style={{ top: `${pos.top}px`, left: pos.left != null ? `${pos.left}px` : undefined, right: pos.right != null ? `${pos.right}px` : undefined }}
        >
          {children}
        </div>,
        document.body,
      )}
    </span>
  )
}
