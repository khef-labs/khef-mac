import { useState, useEffect, useCallback } from 'preact/hooks'
import { Loader, Inbox, Copy, Send, Trash2, RefreshCw, CircleDot, CheckCheck } from 'lucide-preact'
import clsx from 'clsx'
import { PageHeader } from '../../components/layout'
import { useToast, ConfirmModal } from '../../components/ui'
import { useDocumentTitle } from '../../hooks'
import { formatRelativeTime } from '../../lib/format'
import {
  listLiveInboxes,
  redeliverLiveMessage,
  dismissLiveMessage,
  clearLiveInbox,
  type LiveInbox,
} from '../../lib/api'
import styles from './LiveMessagesPage.module.css'

const POLL_MS = 5000

export function LiveMessagesPage() {
  useDocumentTitle('Live Messages')
  const { showToast } = useToast()

  const [inboxes, setInboxes] = useState<LiveInbox[]>([])
  const [selId, setSelId] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [confirmAction, setConfirmAction] = useState<
    | { kind: 'dismiss'; sessionId: string; messageId: string }
    | { kind: 'clear'; sessionId: string; count: number }
    | null
  >(null)

  const fetchList = useCallback(async () => {
    try {
      const res = await listLiveInboxes()
      setInboxes(res.inboxes)
      setError(null)
      // Keep the selection if it still has messages; otherwise pick the first.
      setSelId((prev) => {
        if (prev && res.inboxes.some((b) => b.to_session_id === prev)) return prev
        return res.inboxes[0]?.to_session_id ?? null
      })
    } catch (err: any) {
      setError(err?.message ?? 'Failed to load inboxes')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    fetchList()
    const t = setInterval(fetchList, POLL_MS)
    return () => clearInterval(t)
  }, [fetchList])

  const selected = inboxes.find((b) => b.to_session_id === selId) ?? null

  async function handleCopy(content: string) {
    try {
      await navigator.clipboard.writeText(content)
      showToast('Message copied')
    } catch {
      showToast('Clipboard unavailable', undefined, { variant: 'error' })
    }
  }

  async function handleCopySessionId(sessionId: string) {
    try {
      await navigator.clipboard.writeText(sessionId)
      showToast('Session ID copied')
    } catch {
      showToast('Clipboard unavailable', undefined, { variant: 'error' })
    }
  }

  async function handleRedeliver(sessionId: string, messageId: string) {
    setBusyId(messageId)
    try {
      const res = await redeliverLiveMessage(sessionId, messageId)
      if (res.delivered) {
        showToast(`Re-delivered via ${res.delivery_method ?? 'terminal'}`)
      } else if (res.queued) {
        showToast('Queued — will deliver when the prompt is clear')
      } else {
        showToast(res.delivery_error ?? 'Recipient not reachable — copy and relay manually', undefined, { variant: 'error' })
      }
      await fetchList()
    } catch (err: any) {
      showToast(err?.message ?? 'Re-deliver failed', undefined, { variant: 'error' })
    } finally {
      setBusyId(null)
    }
  }

  async function handleDismiss(sessionId: string, messageId: string) {
    setBusyId(messageId)
    try {
      const res = await dismissLiveMessage(sessionId, messageId)
      if (res.deleted) {
        showToast('Message dismissed')
        await fetchList()
      } else {
        showToast('Could not dismiss message', undefined, { variant: 'error' })
      }
    } catch (err: any) {
      showToast(err?.message ?? 'Dismiss failed', undefined, { variant: 'error' })
    } finally {
      setBusyId(null)
    }
  }

  async function handleClearInbox(sessionId: string) {
    try {
      const res = await clearLiveInbox(sessionId)
      showToast(`Cleared ${res.cleared} message${res.cleared === 1 ? '' : 's'}`)
      await fetchList()
    } catch (err: any) {
      showToast(err?.message ?? 'Clear failed', undefined, { variant: 'error' })
    }
  }

  function runConfirmedAction() {
    const action = confirmAction
    setConfirmAction(null)
    if (!action) return
    if (action.kind === 'dismiss') handleDismiss(action.sessionId, action.messageId)
    else handleClearInbox(action.sessionId)
  }

  return (
    <div class={styles.page} data-testid="live-messages-page">
      <PageHeader
        title="Live Messages"
        breadcrumbs={[{ label: 'Sessions', href: '/sessions' }]}
        hideTitle
      />
      <div class={styles.header}>
        <div class={styles.headerIntro}>
          <h1 class={styles.title} data-testid="live-messages--title">Live Messages</h1>
          <p class={styles.subtitle}>Messages deliver automatically when the recipient finishes responding and clears their prompt. View, copy, re-deliver, or dismiss.</p>
        </div>
        <button class={styles.refreshBtn} onClick={fetchList} title="Refresh">
          <RefreshCw size={14} /> Refresh
        </button>
      </div>

      {loading ? (
        <div class={styles.loading}><Loader size={16} class={styles.spin} /> Loading inboxes…</div>
      ) : error ? (
        <div class={clsx(styles.empty, styles.errorState)}>{error}</div>
      ) : inboxes.length === 0 ? (
        <div class={styles.empty}>
          <Inbox size={28} />
          <p>No pending live messages. Inboxes appear here when a message is queued for a session.</p>
        </div>
      ) : (
        <div class={styles.split}>
          <div class={styles.pane}>
            <div class={styles.paneHead}><span>Inboxes ({inboxes.length})</span></div>
            <div class={styles.paneBody}>
              <div class={styles.list}>
                {inboxes.map((box) => (
                  <div
                    key={box.to_session_id}
                    class={clsx(styles.row, box.to_session_id === selId && styles.rowSel)}
                    onClick={() => setSelId(box.to_session_id)}
                    data-testid={`live-messages--inbox-${box.to_session_id}`}
                  >
                    <span class={clsx(styles.dot, box.to_active ? styles.dotActive : styles.dotIdle)} title={box.to_active ? 'Active session' : 'Inactive session'}>
                      <CircleDot size={12} />
                    </span>
                    <div class={styles.rowLabel}>
                      <div class={styles.rowName}>
                        {box.to_nickname ?? <span class={styles.noNick}>(no nickname)</span>}
                        {box.to_project_handle && <span class={styles.rowProject}>{box.to_project_handle}</span>}
                      </div>
                      <div class={styles.rowMeta}>{box.to_session_id.slice(0, 8)}…</div>
                    </div>
                    {box.count > 0
                      ? <span class={styles.countBadge}>{box.count}</span>
                      : box.read.length > 0
                        ? <span class={styles.readBadge} title="Recently read">✓ {box.read.length}</span>
                        : null}
                  </div>
                ))}
              </div>
            </div>
          </div>

          <div class={styles.pane}>
            {selected ? (
              <>
                <div class={styles.paneHead}>
                  <span>
                    {selected.to_nickname ?? selected.to_session_id.slice(0, 8)}
                    {!selected.to_active && <span class={styles.inactiveTag}>inactive</span>}
                  </span>
                  <div class={styles.detailHeadActions}>
                    <button class={styles.linkBtn} onClick={() => handleCopySessionId(selected.to_session_id)} title="Copy recipient session ID">
                      <Copy size={12} /> Session ID
                    </button>
                    <button class={clsx(styles.linkBtn, styles.danger)} onClick={() => setConfirmAction({ kind: 'clear', sessionId: selected.to_session_id, count: selected.count })} title="Clear all messages in this inbox">
                      <Trash2 size={12} /> Clear all
                    </button>
                  </div>
                </div>
                <div class={styles.paneBody}>
                  <div class={styles.messages}>
                    {selected.messages.map((m) => (
                      <div key={m.id} class={styles.message} data-testid={`live-messages--message-${m.id}`}>
                        <div class={styles.messageMeta}>
                          <span class={styles.fromLabel}>from {m.from_session_id.slice(0, 8)}…</span>
                          <span class={styles.ts}>{formatRelativeTime(m.created_at)}</span>
                        </div>
                        {m.delivery_state && <div class={styles.messageMeta} title={m.delivery_error}>
                          {m.delivery_state === 'queued' ? 'Queued — waiting for a clear prompt'
                            : m.delivery_state === 'notified' ? 'Delivered — awaiting read'
                            : m.delivery_state === 'sending' ? 'Delivery in progress or unconfirmed'
                            : 'Delivery unconfirmed — check recipient before retrying'}
                        </div>}
                        <div class={styles.messageBody}>{m.content}</div>
                        <div class={styles.messageActions}>
                          <button onClick={() => handleCopy(m.content)} title="Copy message content">
                            <Copy size={13} /> Copy
                          </button>
                          <button
                            onClick={() => handleRedeliver(selected.to_session_id, m.id)}
                            disabled={busyId === m.id}
                            title="Re-attempt terminal delivery"
                          >
                            <Send size={13} /> Re-deliver
                          </button>
                          <button
                            class={styles.danger}
                            onClick={() => setConfirmAction({ kind: 'dismiss', sessionId: selected.to_session_id, messageId: m.id })}
                            disabled={busyId === m.id}
                            title="Remove from inbox"
                          >
                            <Trash2 size={13} /> Dismiss
                          </button>
                        </div>
                      </div>
                    ))}

                    {selected.read.length > 0 && (
                      <>
                        {selected.messages.length > 0 && <div class={styles.readDivider}>Recently read</div>}
                        {selected.read.map((m) => (
                          <div key={m.id} class={clsx(styles.message, styles.messageRead)} data-testid={`live-messages--read-${m.id}`}>
                            <div class={styles.messageMeta}>
                              <span class={styles.fromLabel}>from {m.from_session_id.slice(0, 8)}…</span>
                              <span class={styles.readTag} title={m.read_at ? `Read ${formatRelativeTime(m.read_at)}` : 'Read'}>
                                <CheckCheck size={12} /> read{m.read_at ? ` ${formatRelativeTime(m.read_at)}` : ''}
                              </span>
                            </div>
                            <div class={styles.messageBody}>{m.content}</div>
                          </div>
                        ))}
                      </>
                    )}

                    {selected.messages.length === 0 && selected.read.length === 0 && (
                      <div class={styles.empty}>This inbox is empty.</div>
                    )}
                  </div>
                </div>
              </>
            ) : (
              <div class={styles.empty}>Select an inbox to view its messages.</div>
            )}
          </div>
        </div>
      )}

      {confirmAction && (
        <ConfirmModal
          title={confirmAction.kind === 'dismiss' ? 'Dismiss message' : 'Clear inbox'}
          message={
            confirmAction.kind === 'dismiss'
              ? 'Remove this message from the inbox? This cannot be undone.'
              : `Remove all ${confirmAction.count} message${confirmAction.count === 1 ? '' : 's'} from this inbox? This cannot be undone.`
          }
          confirmLabel={confirmAction.kind === 'dismiss' ? 'Dismiss' : 'Clear all'}
          cancelLabel="Cancel"
          variant="danger"
          onConfirm={runConfirmedAction}
          onCancel={() => setConfirmAction(null)}
        />
      )}
    </div>
  )
}
