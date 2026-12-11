import { useRef, useState } from 'preact/hooks'
import { ConfirmModal } from '../../components/ui'
import { counted } from './types'
import styles from '../BrowserTabsPage.module.css'
export interface DedupTab {
  tab_id: string
  window_id: string
  window_position: number
  tab_position: number
  title: string
  url: string
  selected: boolean
  keep: boolean
  reason: string
}
export interface DedupPreview {
  id: string
  expires_at: string
  close_count: number
  kept_count: number
  groups: { url: string; tabs: DedupTab[] }[]
}
export function TabDedupPreview({
  preview,
  busy,
  onConfirm,
  onCancel,
  onRefresh,
}: {
  preview: DedupPreview
  busy: boolean
  onConfirm: (id: string) => Promise<void>
  onCancel: () => void
  onRefresh: () => Promise<void>
}) {
  const pending = useRef(false),
    [error, setError] = useState('')
  async function confirm() {
    if (pending.current || error || !preview.close_count) return
    pending.current = true
    try {
      await onConfirm(preview.id)
    } catch (error) {
      setError((error as Error).message)
    } finally {
      pending.current = false
    }
  }
  if (!preview.groups.length) {
    return (
      <ConfirmModal
        title="No duplicate tabs"
        message="Chrome found no exact address matches among the tabs checked."
        confirmLabel="Done"
        cancelLabel={null}
        onConfirm={onCancel}
        onCancel={onCancel}
      />
    )
  }

  return (
    <div class={styles.parkingPreview}>
      <ConfirmModal
        title={
          preview.close_count
            ? `Close ${counted(preview.close_count, 'duplicate tab')}?`
            : 'No duplicates need closing'
        }
        message="Tabs are grouped by exact address. Selected tabs stay open."
        confirmLabel={preview.close_count ? `Close ${counted(preview.close_count, 'tab')}` : 'Done'}
        cancelLabel={preview.close_count ? 'Cancel' : null}
        confirmDisabled={busy || !!error}
        cancelDisabled={busy}
        dismissOnBackdrop={false}
        onConfirm={preview.close_count ? confirm : onCancel}
        onCancel={() => {
          if (!pending.current) onCancel()
        }}
        footerContent={preview.close_count > 0 && (
          <p class={styles.previewWarning}>
            Closing tabs can discard unsaved edits and Back history.
          </p>
        )}
      >
        {error && (
          <div class={styles.previewControls}>
            <p role="alert">{error}</p>
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                if (pending.current) return
                pending.current = true
                try {
                  await onRefresh()
                } catch (error) {
                  setError((error as Error).message)
                } finally {
                  pending.current = false
                }
              }}
            >
              Refresh preview
            </button>
          </div>
        )}
        <div class={styles.previewBody}>
          {preview.groups.map((group, index) => (
            <section
              key={group.url}
              class={styles.previewWindow}
              aria-label={'Duplicate group ' + (index + 1)}
            >
              <header class={styles.dedupGroupHeader}>
                <code>{group.url}</code>
              </header>
              <ol class={`${styles.previewRows} ${styles.dedupRows}`}>
                {[...group.tabs]
                  .sort(
                    (a, b) =>
                      Number(b.keep) - Number(a.keep) ||
                      a.window_position - b.window_position ||
                      a.tab_position - b.tab_position,
                  )
                  .map((tab) => (
                    <li
                      key={tab.tab_id}
                      class={tab.keep ? styles.previewRowKept : ''}
                    >
                      <div class={styles.previewTabTitle}>
                        <div class={styles.previewTitleLine}>
                          <strong>{tab.title || tab.url}</strong>
                        </div>
                        <small>
                          Window {tab.window_position} · Tab {tab.tab_position}
                        </small>
                      </div>
                      <span class={styles.previewKeepReason}>
                        {tab.keep ? `Stays open · ${tab.reason}` : 'Will close'}
                      </span>
                    </li>
                  ))}
              </ol>
            </section>
          ))}
        </div>
      </ConfirmModal>
    </div>
  )
}
