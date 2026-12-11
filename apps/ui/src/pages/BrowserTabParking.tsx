import { useEffect, useRef, useState } from 'preact/hooks'
import { ConfirmModal } from '../components/ui'
import { SavedSessions } from './browser-tabs/SavedSessions'
import { counted, type Topic } from './browser-tabs/types'
import { ParkingPreview } from './browser-tabs/ParkingPreview'
import { ParkedBatchCard } from './browser-tabs/ParkedBatchCard'
import styles from './BrowserTabsPage.module.css'
export interface ParkItem {
  state_id: string
  page_id: string
  title: string
  url: string
  status: string
  keep_reason: string | null
  last_error_code: string | null
  attempt_count: number
  position?: number
  cleanup?: boolean
}
export interface ParkWindow {
  id: string
  original_position: number
  items: ParkItem[]
}
export interface ParkBatch {
  saved_session_id?: string | null
  id: string
  phase: string
  purpose?: string
  created_at: string
  finished_at?: string | null
  pause_reason: string | null
  pause_requested_at: string | null
  remaining: number
  ready: number
  kept: number
  restored: number
  total: number
  cleanup_ready?: number
  cleanup_removed?: number
  windows: ParkWindow[]
}
export interface Parking {
  batch: ParkBatch | null
  earlier: ParkBatch[]
  batches?: ParkBatch[]
  worker_active?: boolean
}
export type ParkAction = (
  action: string,
  id?: string,
  options?: Record<string, unknown>,
) => Promise<any>
const reason = (code: string | null) =>
  ({
    selected: 'Selected tab',
    'unsupported-url': 'Chrome page that cannot be reopened',
    'outside-selection': 'Outside your selection',
    'changed-or-selected': 'Changed or selected since preview',
    'not-closed': 'Was never closed',
    'user-kept': 'You chose to keep this tab open',
    'placeholder-kept': 'You chose to keep this placeholder open',
    'active-placeholder': 'Needed by an unfinished restore',
    'uncertain-placeholder':
      'Restore ownership is uncertain; keep this placeholder',
    'foreign-placeholder': 'Belongs to another Mac’s restore',
    'placeholder-removed': 'Removed; not saved for restore',
    'placeholder-not-restorable':
      'Disposable placeholder; never recreated by restore',
    'chrome-background':
      'Chrome is in the background. Bring it forward to continue.',
    'allocation-uncertain':
      'Choose a destination window to reconcile an interrupted window creation.',
    'destination-occupied':
      'The destination redirected or was changed. Review it before continuing.',
    'destination-unverified': 'Chrome has not confirmed the destination.',
    user: 'You paused this operation.',
    'user-stop': 'Restore stopped. Your remaining tabs are still saved.',
  })[code || ''] ||
  code ||
  ''
export function BrowserTabParking({
  data,
  busy,
  local,
  act,
  request,
  visible = true,
  machine = '',
  revision = 0,
  collections = [],
}: {
  data: Parking | null
  busy: boolean
  local: boolean
  act: ParkAction
  request: (path: string, body?: unknown) => Promise<any>
  onPrepare: () => void
  visible?: boolean
  machine?: string
  revision?: number
  collections?: Topic[]
}) {
  const saved = [...(data?.batches || [])]
  if (data?.batch && !saved.some((row) => row.id === data.batch!.id))
    saved.unshift(data.batch)
  const batch = saved.find((row) => row.phase === 'preview') || data?.batch
  const working = saved.find((row) => row.phase !== 'parked')
  const running =
    data?.worker_active !== false &&
    saved.some((row) => ['parking', 'restoring'].includes(row.phase))
  const query = ''
  const search = query.trim().toLocaleLowerCase()
  const [deleting, setDeleting] = useState<{
    batch: ParkBatch
    window?: ParkWindow
    item?: ParkItem
  } | null>(null)
  const [completedIds, setCompletedIds] = useState<string[] | null>(null)
  const [deleteError, setDeleteError] = useState('')
  const deletingNow = useRef(false)
  const [preview, setPreview] = useState(false)
  const [review, setReview] = useState<{
    batchId: string
    w: ParkWindow
    i: ParkItem
    actual: string
    expected: string
  } | null>(null)
  const [choose, setChoose] = useState<{
      batchId: string
      w: ParkWindow
      launch: string
      windows: { id: string; position: number }[]
    } | null>(null),
    [destination, setDestination] = useState('')
  const [error, setError] = useState('')
  const [sessionName, setSessionName] = useState('')
  const [sessionLabels, setSessionLabels] = useState('')
  const [sessionCollection, setSessionCollection] = useState('')
  const [previewError, setPreviewError] = useState('')
  const [keepSelection, setKeepSelection] = useState<{
    batchId: string
    ids: Set<string>
  } | null>(null)
  useEffect(() => {
    setSessionName('')
    setSessionLabels('')
    setSessionCollection('')
  }, [batch?.id])
  const confirming = useRef(false)
  const keepIds =
    batch?.phase === 'preview' && keepSelection?.batchId === batch.id
      ? batch.windows
          .flatMap((w) => w.items)
          .filter(
            (i) => i.status === 'ready' && keepSelection.ids.has(i.state_id),
          )
          .map((i) => i.state_id)
      : []
  const keptIds = new Set(keepIds)
  function toggleKeep(stateId: string) {
    if (!batch || busy || confirming.current) return
    setKeepSelection((previous) => {
      const ids = new Set(previous?.batchId === batch.id ? previous.ids : [])
      if (ids.has(stateId)) ids.delete(stateId)
      else ids.add(stateId)
      return { batchId: batch.id, ids }
    })
  }
  useEffect(() => {
    setPreview(local && batch?.phase === 'preview')
    setPreviewError('')
  }, [batch?.id, batch?.phase, local])
  async function inspect(target: ParkBatch, w: ParkWindow, i: ParkItem) {
    try {
      setError('')
      const r = await request('/parking/inspect', {
        id: target.id,
        window_id: w.id,
        state_id: i.state_id,
      })
      setReview({ batchId: target.id, w, i, ...r })
    } catch (e) {
      setError((e as Error).message)
    }
  }
  async function destinations(target: ParkBatch, w: ParkWindow) {
    try {
      setError('')
      const r = await request('/parking/windows', {})
      setDestination(r.windows[0]?.id || '')
      setChoose({
        batchId: target.id,
        w,
        launch: r.instance,
        windows: r.windows,
      })
    } catch (e) {
      setError((e as Error).message)
    }
  }
  function remove(target: ParkBatch, window?: ParkWindow, item?: ParkItem) {
    setDeleteError('')
    setDeleting({ batch: target, window, item })
  }
  async function action(name: string, id: string) {
    try {
      setError('')
      if (!(await act(name, id)))
        setError('The operation could not be completed. Try again.')
    } catch (error) {
      setError((error as Error).message)
    }
  }
  function card(row: ParkBatch) {
    return (
      <ParkedBatchCard
        key={row.id}
        batch={row}
        query={search}
        busy={busy || running}
        local={local}
        workerActive={data?.worker_active !== false}
        blocked={!!working && working.id !== row.id}
        reason={reason}
        onAction={(name, id) => {
          void action(name, id)
        }}
        onPreview={() => setPreview(true)}
        onDelete={remove}
        onInspect={inspect}
        onDestinations={destinations}
      />
    )
  }
  return (
    <div class={styles.parking}>
      <section
        hidden={!visible}
        aria-label="Sessions view"
        class={styles.parkedView}
      >
        {error && <p role="alert">{error}</p>}
        {saved.some((row) => row.phase !== 'parked' && !row.finished_at) && (
          <h3>Current operation</h3>
        )}
        {saved
          .filter((row) => row.phase !== 'parked' && !row.finished_at)
          .map(card)}
        {visible && machine && (
          <SavedSessions
            machine={machine}
            revision={revision}
            local={local}
            request={request}
          />
        )}
      </section>
      {preview && local && batch && (
        <ParkingPreview
          key={batch.id}
          batch={batch}
          busy={busy}
          keepIds={keptIds}
          error={previewError}
          sessionName={sessionName}
          sessionLabels={sessionLabels}
          onSessionName={setSessionName}
          onSessionLabels={setSessionLabels}
          collections={collections}
          sessionCollection={sessionCollection}
          onSessionCollection={setSessionCollection}
          reason={reason}
          onToggle={toggleKeep}
          onWindow={(window) => {
            if (busy || confirming.current) return
            const candidates = window.items
              .filter((item) => item.status === 'ready')
              .map((item) => item.state_id)
            setKeepSelection((previous) => {
              const ids = new Set(
                previous?.batchId === batch.id ? previous.ids : [],
              )
              const undo = candidates.every((id) => ids.has(id))
              for (const id of candidates) {
                if (undo) ids.delete(id)
                else ids.add(id)
              }
              return { batchId: batch.id, ids }
            })
          }}
          onReset={() => {
            if (!busy && !confirming.current) setKeepSelection(null)
          }}
          onConfirm={async () => {
            if (confirming.current) return
            confirming.current = true
            setPreviewError('')
            try {
              const cleanup = batch.windows
                .flatMap((window) => window.items)
                .filter(
                  (item) =>
                    item.cleanup &&
                    item.status === 'ready' &&
                    !keptIds.has(item.state_id),
                )
                .map((item) => item.state_id)
              const hasCleanup = batch.windows.some((window) =>
                window.items.some((item) => item.cleanup),
              )
              if (
                await act(
                  hasCleanup ? 'park-selected-cleanup' : 'park-selected',
                  batch.id,
                  {
                    keep_state_ids: keepIds,
                    session_name: sessionName,
                    session_labels: sessionLabels
                      .split(',')
                      .map((label) => label.trim())
                      .filter(Boolean),
                    ...(sessionCollection
                      ? { session_collection_id: sessionCollection }
                      : {}),
                    ...(hasCleanup ? { cleanup_state_ids: cleanup } : {}),
                  },
                )
              )
                setPreview(false)
            } catch (error) {
              setPreviewError((error as Error).message)
            } finally {
              confirming.current = false
            }
          }}
          onCancel={async () => {
            if (confirming.current) return
            setPreview(false)
            await act('cancel', batch.id)
          }}
        />
      )}
      {(deleting || completedIds) && (
        <ConfirmModal
          title={
            completedIds
              ? 'Delete all completed batches?'
              : deleting?.item
                ? 'Delete saved tab?'
                : 'Delete saved batch?'
          }
          message={
            completedIds
              ? `Delete all ${counted(completedIds.length, 'completed batch')} on this Mac, including any hidden by search? Saved batches stay available to restore.`
              : deleting?.item
                ? 'Remove this tab from this saved batch only. Captured history and currently open Chrome tabs stay unchanged. Removing the last saved tab retires the empty batch.'
                : 'Permanently remove this batch and its saved tabs. Captured history and currently open Chrome tabs stay unchanged.'
          }
          confirmLabel={
            completedIds
              ? 'Delete all'
              : deleting?.item
                ? 'Delete tab'
                : 'Delete batch'
          }
          variant="danger"
          confirmDisabled={busy || running || !local}
          cancelDisabled={busy || deletingNow.current}
          onCancel={() => {
            if (!deletingNow.current) {
              setDeleting(null)
              setCompletedIds(null)
            }
          }}
          onConfirm={async () => {
            if (deletingNow.current) return
            deletingNow.current = true
            setDeleteError('')
            try {
              if (!completedIds && !deleting) return
              const result = completedIds
                ? await act('delete-completed', undefined, {
                    batch_ids: completedIds,
                  })
                : await act('delete', deleting!.batch.id, {
                    delete_scope: deleting?.item ? 'item' : 'batch',
                    ...(deleting?.item
                      ? {
                          window_id: deleting.window!.id,
                          state_id: deleting.item.state_id,
                        }
                      : {}),
                  })
              if (!result)
                throw Error('Could not delete the saved record. Try again.')
              setDeleting(null)
              setCompletedIds(null)
            } catch (error) {
              setDeleteError((error as Error).message)
            } finally {
              deletingNow.current = false
            }
          }}
        >
          {deleting?.item && <p>{deleting.item.title || deleting.item.url}</p>}
          {deleteError && <p role="alert">{deleteError}</p>}
        </ConfirmModal>
      )}
      {review && (
        <ConfirmModal
          title="Review restored destination"
          message="Chrome redirected or the destination changed. Mark it restored only if this is the page you expected."
          confirmLabel="Accept this destination"
          confirmDisabled={busy}
          onCancel={() => setReview(null)}
          onConfirm={async () => {
            const accepted = await act('accept', review.batchId, {
              window_id: review.w.id,
              state_id: review.i.state_id,
              confirm_url: review.actual,
            })
            if (accepted) setReview(null)
          }}
        >
          <p>Saved URL: {review.expected}</p>
          <p>Current URL: {review.actual}</p>
        </ConfirmModal>
      )}
      {choose && (
        <ConfirmModal
          title="Choose destination window"
          message="An interrupted window creation could not be confirmed. Choose a currently open regular Chrome window; Khef will add the saved tabs without overwriting its existing pages."
          confirmLabel="Use this window"
          confirmDisabled={busy || !destination}
          onCancel={() => setChoose(null)}
          onConfirm={async () => {
            const changed = await act('destination', choose.batchId, {
              window_id: choose.w.id,
              restore_window_id: destination,
              restore_launch: choose.launch,
            })
            if (changed) setChoose(null)
          }}
        >
          <label>
            Chrome window
            <select
              value={destination}
              onChange={(e) => setDestination(e.currentTarget.value)}
            >
              {choose.windows.map((w) => (
                <option key={w.id} value={w.id}>
                  Window {w.position} · {w.id}
                </option>
              ))}
            </select>
          </label>
          {!choose.windows.length && (
            <p>Open a regular Chrome window, then refresh these choices.</p>
          )}
        </ConfirmModal>
      )}
    </div>
  )
}
