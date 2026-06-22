import clsx from 'clsx'
import { RefreshCw } from 'lucide-preact'
import styles from './ContentStylePicker.module.css'

/**
 * Generic picker UI for content-styling dimensions.
 *
 * Each row is a self-contained config: a label, an options list (with labels
 * and optional hints), the currently-selected value, and a pick handler. An
 * optional cycle button advances through the options. Used by both
 * ContentStyleMenu (per-memory) and ProjectPage's styling card.
 */

export interface PickerRow<T extends string = string> {
  label: string
  /** Optional muted suffix shown next to the label (e.g. "(project: Sunrise)") */
  hint?: string
  options: readonly { value: T; label: string; hint?: string }[]
  value: T
  onPick: (next: T) => void
  /** Optional — if provided, a small cycle button advances through `options` */
  onCycle?: () => void
  cycleHotkey?: string
}

interface Props {
  rows: PickerRow[]
  saving?: boolean
  error?: string | null
}

export function ContentStylePicker({ rows, saving, error }: Props) {
  return (
    <div class={styles.root}>
      {saving && <div class={styles.savingBadge}>Saving…</div>}
      {rows.map((row) => (
        <div class={styles.row} key={row.label}>
          <div class={styles.rowHeader}>
            <span class={styles.rowLabel}>
              {row.label}
              {row.hint && <span class={styles.rowHint}>{row.hint}</span>}
            </span>
            {row.onCycle && (
              <button
                type="button"
                class={styles.cycleBtn}
                onClick={row.onCycle}
                title={row.cycleHotkey ? `Cycle (${row.cycleHotkey})` : 'Cycle'}
              >
                <RefreshCw size={11} />
              </button>
            )}
          </div>
          <div class={styles.pills}>
            {row.options.map((opt) => (
              <button
                key={opt.value}
                type="button"
                class={clsx(styles.pill, opt.value === row.value && styles.pillActive)}
                onClick={() => row.onPick(opt.value)}
                title={opt.hint}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      ))}
      {error && <div class={styles.error}>{error}</div>}
    </div>
  )
}
