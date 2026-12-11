import { useState } from 'preact/hooks'
import { ChevronDown, Search } from 'lucide-preact'
import { ConfirmModal } from '../../components/ui'
import type { ParkBatch, ParkWindow } from '../BrowserTabParking'
import { counted, type Topic } from './types'
import styles from '../BrowserTabsPage.module.css'

function address(url: string, unused = false) {
  if (isMarker(url))
    return unused
      ? 'Temporary tab from an earlier restore'
      : 'Temporary tab used by Khef restore'
  if (url.startsWith('file:')) {
    try {
      return 'Local file · ' + decodeURIComponent(new URL(url).pathname)
    } catch {
      return url
    }
  }
  return url.replace(/^https?:\/\//i, '')
}
function isMarker(url: string) {
  const suffix =
    /^about:blank#khef-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-([1-9][0-9]{0,18})$/.exec(
      url,
    )?.[1]
  return !!suffix && (suffix.length < 19 || suffix <= '9223372036854775807')
}
function title(item: { title: string; url: string; cleanup?: boolean }) {
  if (item.cleanup) return 'Unused restore tab'
  return isMarker(item.url) ? 'Restore tab' : item.title || item.url
}

export function ParkingPreview({
  batch,
  busy,
  keepIds,
  error,
  reason,
  onToggle,
  onWindow,
  onReset,
  onConfirm,
  onCancel,
  sessionName = '',
  sessionLabels = '',
  onSessionName,
  onSessionLabels,
  collections = [],
  sessionCollection = '',
  onSessionCollection,
}: {
  batch: ParkBatch
  busy: boolean
  keepIds: Set<string>
  error: string
  reason: (code: string | null) => string
  onToggle: (id: string) => void
  onWindow: (window: ParkWindow) => void
  onReset: () => void
  onConfirm: () => Promise<void>
  onCancel: () => Promise<void>
  sessionName?: string
  sessionLabels?: string
  onSessionName?: (value: string) => void
  onSessionLabels?: (value: string) => void
  collections?: Topic[]
  sessionCollection?: string
  onSessionCollection?: (value: string) => void
}) {
  const [filter, setFilter] = useState(''),
    [collapsed, setCollapsed] = useState(new Set<string>())
  const all = batch.windows.flatMap((w) => w.items)
  const eligible = all.filter(
    (i) => i.status === 'ready' || i.status === 'closing',
  )
  const manual = eligible.filter((i) => keepIds.has(i.state_id)).length
  const required = all.filter((i) => i.status === 'kept').length
  const close = eligible.length - manual,
    staying = required + manual
  const hasCleanup = all.some((item) => item.cleanup)
  const removing = eligible.filter(
    (item) => item.cleanup && !keepIds.has(item.state_id),
  ).length
  const parking = close - removing
  const legacyMarkers = all.some(
    (item) => isMarker(item.url) && item.keep_reason === 'unsupported-url',
  )
  const confirmation = removing
    ? parking
      ? `Park ${counted(parking, 'tab')} and remove ${counted(removing, 'restore tab')}`
      : `Remove ${counted(removing, 'restore tab')}`
    : close
      ? 'Park and close ' + counted(close, 'tab')
      : 'Keep all tabs open'
  const duplicates = new Map<string, number>()
  for (const item of all)
    duplicates.set(item.url, (duplicates.get(item.url) || 0) + 1)
  const query = filter.trim().toLocaleLowerCase()
  const matches = (item: (typeof all)[number]) =>
    !query ||
    `${title(item)} ${address(item.url, !!item.cleanup)}`
      .toLocaleLowerCase()
      .includes(query)
  const shown = all.filter(matches).length
  return (
    <div class={styles.parkingPreview}>
      <ConfirmModal
        title={
          removing
            ? parking
              ? `Park ${counted(parking, 'tab')} and clean up?`
              : `Remove ${counted(removing, 'unused restore tab')}?`
            : close
              ? 'Park ' + counted(close, 'tab') + '?'
              : 'Keep all tabs open?'
        }
        message={
          hasCleanup
            ? 'Regular tabs are saved to a reusable session. Unused restore tabs are removed and will not be restored. Switch on any tab you want to keep open.'
            : 'Khef saves them as a reusable session and closes them. Switch on any tab you want to keep open.'
        }
        confirmLabel={confirmation}
        confirmDisabled={busy}
        cancelDisabled={busy}
        dismissOnBackdrop={false}
        onConfirm={onConfirm}
        onCancel={onCancel}
        footerContent={
          <p class={styles.previewWarning}>
            Restore brings back addresses, windows and tab order.
            <br />
            <strong>Unsaved edits and Back history may be lost.</strong>
          </p>
        }
      >
        <div class={styles.previewControls}>
          {onSessionName && (
            <label>
              Session name
              <input
                maxLength={160}
                placeholder="Defaults to the date and time"
                value={sessionName}
                disabled={busy}
                onInput={(event) => onSessionName(event.currentTarget.value)}
              />
            </label>
          )}
          {onSessionLabels && (
            <label>
              Labels
              <input
                maxLength={1200}
                placeholder="Separate labels with commas"
                value={sessionLabels}
                disabled={busy}
                onInput={(event) => onSessionLabels(event.currentTarget.value)}
              />
            </label>
          )}
          {error && <p role="alert">{error}</p>}
          {onSessionCollection && (
            <label>
              Also place parked pages in a collection
              <select
                value={sessionCollection}
                disabled={busy}
                onChange={(event) =>
                  onSessionCollection(event.currentTarget.value)
                }
              >
                <option value="">No collection</option>
                {collections.map((collection) => (
                  <option value={collection.id}>{collection.name}</option>
                ))}
              </select>
            </label>
          )}
          {legacyMarkers && (
            <p class={styles.previewFilterCount}>
              To check temporary restore tabs for cleanup, cancel this preview
              and choose Park tabs again.
            </p>
          )}
          <div
            class={styles.previewSummary}
            role="status"
            aria-live="polite"
            aria-atomic="true"
          >
            <div class={styles.previewRange} aria-hidden="true">
              <span
                class={styles.previewRangeClose}
                style={{
                  width: `${all.length ? (close / all.length) * 100 : 0}%`,
                }}
              />
              <span
                class={styles.previewRangeRequired}
                style={{
                  width: `${all.length ? (required / all.length) * 100 : 0}%`,
                }}
              />
              <span
                class={styles.previewRangeManual}
                style={{
                  width: `${all.length ? (manual / all.length) * 100 : 0}%`,
                }}
              />
            </div>
            <p>
              <strong>
                {hasCleanup
                  ? `${parking} park · ${removing} remove`
                  : `${close} close`}
              </strong>{' '}
              · <b>{staying} stay open</b>{' '}
              <span>
                ({required} required, {manual} your choice)
              </span>
            </p>
          </div>
          <div class={styles.previewFilter}>
            <label>
              <Search size={16} aria-hidden="true" />
              <input
                aria-label="Filter by title or site"
                placeholder="Filter by title or site"
                value={filter}
                onInput={(e) => setFilter(e.currentTarget.value)}
              />
            </label>
            <button
              type="button"
              onClick={onReset}
              disabled={busy || manual === 0}
            >
              Reset choices
            </button>
          </div>
          {query && (
            <p class={styles.previewFilterCount}>
              Showing {shown} of {all.length} tabs. Choices and confirmation
              apply to the full preview.
            </p>
          )}
        </div>
        <div class={styles.previewBody}>
          {[...batch.windows]
            .sort((a, b) => a.original_position - b.original_position)
            .map((window) => {
              // Assign fallbacks before partitioning so displayed Chrome positions
              // do not change when required rows move above selectable rows.
              const rows = window.items
                .map((item, index) => ({
                  ...item,
                  position: item.position ?? index + 1,
                }))
                .sort(
                  (a, b) =>
                    Number(b.status === 'kept') - Number(a.status === 'kept') ||
                    a.position - b.position,
                )
              const visible = rows.filter(matches)
              if (query && !visible.length) return null
              const candidates = rows.filter((i) =>
                ['ready', 'closing'].includes(i.status),
              )
              const choices = candidates.filter((i) =>
                keepIds.has(i.state_id),
              ).length
              const closes = candidates.length - choices,
                keeps = rows.length - closes
              const whole =
                candidates.length > 0 && choices === candidates.length
              const isCollapsed = collapsed.has(window.id)
              const listId = 'parking-window-' + window.id
              return (
                <section
                  key={window.id}
                  class={styles.previewWindow}
                  aria-label={'Window ' + window.original_position}
                >
                  <header class={styles.previewWindowHeader}>
                    <button
                      type="button"
                      class={styles.previewWindowToggle}
                      aria-label={'Window ' + window.original_position}
                      aria-expanded={!isCollapsed}
                      aria-controls={listId}
                      onClick={() =>
                        setCollapsed((previous) => {
                          const next = new Set(previous)
                          if (next.has(window.id)) next.delete(window.id)
                          else next.add(window.id)
                          return next
                        })
                      }
                    >
                      <ChevronDown
                        size={16}
                        aria-hidden="true"
                        class={
                          isCollapsed ? styles.previewCollapsedChevron : ''
                        }
                      />
                      <strong>Window {window.original_position}</strong>
                      <span>
                        {counted(rows.length, 'tab')} · {closes} close · {keeps}{' '}
                        stay
                      </span>
                    </button>
                    {candidates.length > 0 && (
                      <button
                        type="button"
                        class={styles.previewWholeWindow}
                        disabled={busy}
                        onClick={() => onWindow(window)}
                      >
                        {whole ? 'Undo keep whole window' : 'Keep whole window'}
                      </button>
                    )}
                  </header>
                  <ol
                    id={listId}
                    class={styles.previewRows}
                    hidden={isCollapsed}
                  >
                    {visible.map((item) => {
                      const automatic = item.status === 'kept',
                        kept = automatic || keepIds.has(item.state_id)
                      const duplicate = duplicates.get(item.url) || 0
                      return (
                        <li
                          key={item.state_id}
                          class={kept ? styles.previewRowKept : ''}
                        >
                          <span
                            class={styles.previewPosition}
                            aria-label={'Tab position ' + item.position}
                          >
                            {item.position}
                          </span>
                          <div class={styles.previewTabTitle}>
                            <div class={styles.previewTitleLine}>
                              <strong>{title(item)}</strong>
                              {item.cleanup && (
                                <span class={styles.previewBadge}>
                                  Remove unless kept open
                                </span>
                              )}
                              {duplicate > 1 && (
                                <span class={styles.previewBadge}>
                                  {duplicate === 2
                                    ? 'Open twice'
                                    : `Open ${duplicate} times`}
                                </span>
                              )}
                              {item.url.startsWith('file:') && (
                                <span class={styles.previewBadge}>
                                  Local file
                                </span>
                              )}
                            </div>
                            <code
                              class={styles.previewAddress}
                              title={item.url}
                            >
                              {address(item.url, !!item.cleanup)}
                            </code>
                          </div>
                          {automatic ? (
                            <span class={styles.previewKeepReason}>
                              {isMarker(item.url) &&
                              item.keep_reason === 'unsupported-url'
                                ? 'Keep for now · new preview needed for cleanup'
                                : 'Stays open · ' + reason(item.keep_reason)}
                            </span>
                          ) : (
                            <button
                              class={styles.previewSwitch}
                              role="switch"
                              type="button"
                              aria-label={'Keep ' + title(item) + ' open'}
                              aria-checked={kept}
                              disabled={busy}
                              onClick={() => onToggle(item.state_id)}
                            >
                              <span>Keep open</span>
                              <i aria-hidden="true" />
                            </button>
                          )}
                        </li>
                      )
                    })}
                  </ol>
                </section>
              )
            })}
          {!shown && (
            <p class={styles.previewEmpty}>
              No tabs match this filter. Your choices still apply to the full
              preview.
            </p>
          )}
        </div>
      </ConfirmModal>
    </div>
  )
}
