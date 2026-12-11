import { useEffect, useRef, useState } from 'preact/hooks'
import { ConfirmModal } from '../../components/ui'
import { counted } from './types'
import styles from './TabsWorkspace.module.css'

interface Destination {
  id: string
  name: string | null
  created_at: string
  windows: { id: string; name: string | null }[]
}

export function SessionDestination({
  pageIds,
  suggestedName,
  machine,
  request,
  save,
  onClose,
  onSaved,
}: {
  pageIds: string[]
  suggestedName?: string
  machine: string
  request: (path: string, body?: unknown, signal?: AbortSignal) => Promise<any>
  save: (path: string, body: unknown) => Promise<any>
  onClose: () => void
  onSaved: (id: string) => void
}) {
  const [sessions, setSessions] = useState<Destination[]>([])
  const [destination, setDestination] = useState('')
  const [windowId, setWindowId] = useState('')
  const [name, setName] = useState(suggestedName || '')
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const submitting = useRef(false)

  useEffect(() => {
    const controller = new AbortController()
    request(
      '/sessions?' + new URLSearchParams({ machine }),
      undefined,
      controller.signal,
    )
      .then((data) => {
        if (controller.signal.aborted) return
        if (!Array.isArray(data.sessions)) throw Error('Could not load saved sessions.')
        setSessions(data.sessions)
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message)
      })
    return () => controller.abort()
  }, [machine])
  const selected = sessions.find((session) => session.id === destination)
  return (
    <ConfirmModal
      title={suggestedName ? 'Make a session' : 'Add to session'}
      message={counted(pageIds.length, 'page') + ' selected'}
      initialFocus="field"
      confirmLabel={destination ? 'Add pages' : 'Create session'}
      confirmDisabled={pending || (destination !== '' && !windowId)}
      cancelDisabled={pending}
      onCancel={onClose}
      onConfirm={async () => {
        if (submitting.current) return
        submitting.current = true
        setPending(true)
        setError('')
        try {
          const result = await save(
            '/sessions',
            destination
              ? {
                  action: 'add-tabs',
                  id: destination,
                  window_id: windowId,
                  page_ids: pageIds,
                }
              : {
                  action: 'create',
                  name: name.trim() || undefined,
                  page_ids: pageIds,
                },
          )
          onSaved(result.id)
        } catch (e) {
          setError((e as Error).message)
        } finally {
          submitting.current = false
          setPending(false)
        }
      }}
    >
      <div class={styles.fields}>
        <label>
          Session
          <select
            aria-label="Session"
            disabled={pending}
            value={destination}
            onChange={(e) => {
              const id = e.currentTarget.value
              setDestination(id)
              setWindowId(
                sessions.find((row) => row.id === id)?.windows[0]?.id || '',
              )
            }}
          >
            <option value="">New session</option>
            {sessions.map((row) => (
              <option key={row.id} value={row.id}>
                {row.name || new Date(row.created_at).toLocaleString()}
              </option>
            ))}
          </select>
        </label>
        {selected ? (
          <label>
            Window
            <select
              aria-label="Window"
              disabled={pending}
              value={windowId}
              onChange={(e) => setWindowId(e.currentTarget.value)}
            >
              {selected.windows.map((win, index) => (
                <option key={win.id} value={win.id}>
                  {win.name || 'Window ' + (index + 1)}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <label>
            Session name
            <input
              disabled={pending}
              maxLength={160}
              placeholder="Use the current date and time"
              value={name}
              onInput={(e) => setName(e.currentTarget.value)}
            />
          </label>
        )}
        {error && <p role="alert">{error}</p>}
      </div>
    </ConfirmModal>
  )
}
