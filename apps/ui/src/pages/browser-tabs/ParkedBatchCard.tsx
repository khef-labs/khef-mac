import type { ParkBatch, ParkItem, ParkWindow } from '../BrowserTabParking'
import { counted } from './types'
import styles from '../BrowserTabsPage.module.css'
const batchDate = new Intl.DateTimeFormat(undefined, {
  weekday: 'short',
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
})
export function batchName(createdAt: string) {
  return batchDate.format(new Date(createdAt))
}
export function ParkedBatchCard({
  batch,
  query,
  busy,
  local,
  blocked,
  reason,
  onAction,
  onPreview,
  onDelete,
  onInspect,
  onDestinations,
  workerActive = true,
}: {
  batch: ParkBatch
  query: string
  busy: boolean
  local: boolean
  blocked: boolean
  reason: (code: string | null) => string
  onAction: (action: string, id: string) => void
  onPreview: () => void
  onDelete: (batch: ParkBatch, window?: ParkWindow, item?: ParkItem) => void
  onInspect: (batch: ParkBatch, window: ParkWindow, item: ParkItem) => void
  onDestinations: (batch: ParkBatch, window: ParkWindow) => void
  workerActive?: boolean
}) {
  const active = workerActive && ['parking', 'restoring'].includes(batch.phase)
  const locked = busy || active || blocked || !local
  const deletionLocked = busy || active || !local || batch.phase === 'preview'
  const date = batchName(batch.created_at)
  const matchesBatch =
    !!query && `${date} ${batch.phase}`.toLocaleLowerCase().includes(query)
  const matches = (item: ParkItem) =>
    !query ||
    matchesBatch ||
    `${item.title} ${item.url}`.toLocaleLowerCase().includes(query)
  const rows = batch.windows.flatMap((window) =>
    window.items.filter((item) => item.status !== 'kept' && !item.cleanup),
  )
  const shown = rows.filter(matches)
  if (query && !matchesBatch && !shown.length) return null
  return (
    <article class={styles.card} data-batch-id={batch.id} aria-label={date}>
      <header class={styles.cardHeading}>
        <h3>
          <time dateTime={batch.created_at}>{date}</time>
        </h3>
        <span class={styles.badge}>{batch.phase}</span>
      </header>
      <p>
        {counted(rows.length, 'saved tab')} ·{' '}
        {counted(batch.windows.length, 'window')}
      </p>
      <p>
        {counted(batch.remaining, 'tab')} remaining · {batch.restored} restored
        · {batch.kept} stayed open
      </p>
      {!!batch.cleanup_ready && (
        <p>
          {counted(batch.cleanup_ready, 'unused restore tab')} awaiting cleanup.
          These are not restorable pages.
        </p>
      )}
      {!!batch.cleanup_removed && (
        <p>{counted(batch.cleanup_removed, 'unused restore tab')} removed.</p>
      )}
      {batch.pause_reason && <p role="status">{reason(batch.pause_reason)}</p>}
      {batch.total > 0 && !batch.finished_at && (
        <progress
          max={batch.total}
          value={batch.restored}
          aria-label={date + ' restore progress'}
        />
      )}
      <div class={styles.parkedBatchActions}>
        {!batch.finished_at && batch.phase === 'preview' && (
          <button disabled={busy || !local} onClick={onPreview}>
            Review parking preview
          </button>
        )}
        {!batch.finished_at &&
          batch.phase !== 'preview' &&
          (batch.ready > 0 || !!batch.cleanup_ready) && (
            <button
              disabled={locked}
              onClick={() => onAction('park', batch.id)}
            >
              {batch.cleanup_ready
                ? batch.ready
                  ? 'Continue parking and cleanup'
                  : 'Continue cleanup'
                : 'Continue parking'}
            </button>
          )}
        {!batch.finished_at &&
          batch.phase !== 'preview' &&
          batch.remaining > 0 && (
            <button
              class={styles.primary}
              disabled={locked}
              onClick={() =>
                onAction(
                  batch.saved_session_id && batch.phase === 'restoring'
                    ? 'resume'
                    : 'restore',
                  batch.id,
                )
              }
            >
              {batch.purpose === 'open-topic'
                ? 'Continue opening'
                : batch.restored
                  ? 'Continue restore'
                  : 'Restore ' + counted(batch.remaining, 'tab')}
            </button>
          )}
        {active && (
          <>
            <button
              disabled={!local || !!batch.pause_requested_at}
              onClick={() => onAction('pause', batch.id)}
            >
              Pause
            </button>
            <button
              disabled={!local || !!batch.pause_requested_at}
              onClick={() => onAction('stop', batch.id)}
            >
              Stop
            </button>
          </>
        )}
        {batch.phase === 'preview' ? (
          <button
            disabled={busy || !local}
            onClick={() => onAction('cancel', batch.id)}
          >
            Cancel preview
          </button>
        ) : (
          <button
            disabled={deletionLocked}
            onClick={() =>
              batch.saved_session_id
                ? onAction('discard', batch.id)
                : onDelete(batch)
            }
          >
            {batch.saved_session_id
              ? 'Discard restore attempt'
              : 'Delete batch…'}
          </button>
        )}
      </div>
      {query && (
        <small>
          {shown.length} of {rows.length} saved tabs match. Batch actions apply
          to the full batch.
        </small>
      )}
      {batch.windows.map((window) => {
        const saved = window.items.filter(
          (item) => item.status !== 'kept' && !item.cleanup && matches(item),
        )
        if (!saved.length) return null
        return (
          <details key={window.id} open={query ? true : undefined}>
            <summary>
              Window {window.original_position} · {counted(saved.length, 'tab')}
            </summary>
            {saved.map((item) => (
              <div
                key={item.state_id}
                class={styles.parkItem}
                data-state-id={item.state_id}
              >
                <div class={styles.parkedItemText}>
                  <strong>{item.title || item.url}</strong>
                  <small class={styles.parkedUrl} title={item.url}>
                    {item.url}
                  </small>
                  <small>
                    {item.status}
                    {item.last_error_code
                      ? ' · ' + reason(item.last_error_code)
                      : ''}
                  </small>
                </div>
                <button
                  disabled={deletionLocked}
                  aria-label={
                    'Delete ' + (item.title || item.url) + ' from this batch'
                  }
                  onClick={() => onDelete(batch, window, item)}
                >
                  Delete tab
                </button>
                {local && item.last_error_code === 'destination-occupied' && (
                  <button
                    disabled={locked}
                    onClick={() => onInspect(batch, window, item)}
                  >
                    Review destination
                  </button>
                )}
              </div>
            ))}
            {local &&
              window.items.some(
                (item) => item.last_error_code === 'allocation-uncertain',
              ) && (
                <button
                  disabled={locked}
                  onClick={() => onDestinations(batch, window)}
                >
                  Choose destination window
                </button>
              )}
          </details>
        )
      })}
      {!rows.length && (
        <p>
          {batch.cleanup_ready
            ? 'Only temporary restore-tab cleanup remains.'
            : 'No saved pages in this batch.'}
        </p>
      )}
    </article>
  )
}
