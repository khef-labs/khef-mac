import type { ComponentChildren } from 'preact'
import { useLayoutEffect, useRef } from 'preact/hooks'
import styles from './ConfirmModal.module.css'

interface Props {
  title: string
  message: string
  confirmLabel?: string
  cancelLabel?: string | null
  variant?: 'danger' | 'default'
  confirmDisabled?: boolean
  cancelDisabled?: boolean
  dismissOnBackdrop?: boolean
  initialFocus?: 'confirm' | 'field'
  children?: ComponentChildren
  footerContent?: ComponentChildren
  onConfirm: () => void | Promise<void>
  onCancel: () => void
}

export function ConfirmModal({
  title,
  message,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  variant = 'default',
  confirmDisabled = false,
  cancelDisabled = false,
  dismissOnBackdrop = true,
  initialFocus = 'confirm',
  children,
  footerContent,
  onConfirm,
  onCancel,
}: Props) {
  const confirmRef = useRef<HTMLButtonElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const latest = useRef({ onCancel, cancelDisabled })
  latest.current = { onCancel, cancelDisabled }

  useLayoutEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    const enabled = () =>
      Array.from(
        dialogRef.current?.querySelectorAll<HTMLElement>(
          'button:not(:disabled),input:not(:disabled),textarea:not(:disabled),select:not(:disabled),a[href],summary,[tabindex="0"]',
        ) || [],
      ).filter((el) => {
        if (
          !el.getClientRects().length ||
          getComputedStyle(el).visibility === 'hidden'
        )
          return false
        for (
          let parent = el.parentElement;
          parent && parent !== dialogRef.current;
          parent = parent.parentElement
        ) {
          if (
            parent.tagName === 'DETAILS' &&
            !(parent as HTMLDetailsElement).open
          ) {
            const summary = Array.from(parent.children).find(
              (child) => child.tagName === 'SUMMARY',
            )
            if (!summary?.contains(el)) return false
          }
        }
        return true
      })
    const field = dialogRef.current?.querySelector<HTMLElement>(
      'input:not(:disabled),textarea:not(:disabled),select:not(:disabled)',
    )
    const target =
      initialFocus === 'field' && field
        ? field
        : !confirmRef.current?.disabled
          ? confirmRef.current
          : enabled()[0]
    target?.focus({ preventScroll: true })

    const handleKeyDown = (e: KeyboardEvent) => {
      const dialogs = document.querySelectorAll(
        '[role="dialog"][aria-modal="true"]',
      )
      if (dialogs[dialogs.length - 1] !== dialogRef.current) return
      if (e.key === 'Escape') {
        e.preventDefault()
        if (!latest.current.cancelDisabled) latest.current.onCancel()
      } else if (e.key === 'Tab') {
        const fields = enabled(),
          first = fields[0],
          last = fields.at(-1)
        if (!first) {
          e.preventDefault()
          return
        }
        if (
          !dialogRef.current?.contains(document.activeElement) ||
          (e.shiftKey && document.activeElement === first)
        ) {
          e.preventDefault()
          ;(e.shiftKey ? last : first)?.focus()
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault()
          first.focus()
        }
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
      if (previous?.isConnected) previous.focus({ preventScroll: true })
    }
    // Callback identity changes during typing/polling must never steal focus.
  }, [])

  return (
    <div
      class={styles.overlay}
      onClick={(e) => {
        if (
          e.target === e.currentTarget &&
          dismissOnBackdrop &&
          !cancelDisabled
        )
          onCancel()
      }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="confirm-title"
      ref={dialogRef}
    >
      <div class={styles.modal}>
        <h2 id="confirm-title" class={styles.title}>
          {title}
        </h2>
        <p class={styles.message}>{message}</p>
        {children}
        <div class={styles.actions}>
          {footerContent}
          {cancelLabel != null && (
            <button
              class={styles.cancelButton}
              onClick={onCancel}
              disabled={cancelDisabled}
              type="button"
              data-testid="confirm-modal--cancel-button"
            >
              {cancelLabel}
            </button>
          )}
          <button
            ref={confirmRef}
            class={
              variant === 'danger' ? styles.dangerButton : styles.confirmButton
            }
            onClick={onConfirm}
            disabled={confirmDisabled}
            type="button"
            data-testid="confirm-modal--confirm-button"
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}
