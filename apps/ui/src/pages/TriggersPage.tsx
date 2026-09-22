import { useState, useEffect, useCallback, useRef } from 'preact/hooks'
import { useLocation } from 'wouter-preact'
import { Loader, Zap, Plus, Trash2, AlertTriangle } from 'lucide-preact'
import clsx from 'clsx'
import { PageHeader } from '../components/layout'
import { useToast, ConfirmModal } from '../components/ui'
import { useDocumentTitle } from '../hooks'
import { formatRelativeTime } from '../lib/format'
import {
  listTriggers,
  getTrigger,
  createTrigger,
  updateTrigger,
  deleteTrigger,
  evaluateTrigger,
  listConditionTypes,
  getTaskRunnerStatus,
} from '../lib/api'
import type {
  Trigger,
  TriggerFire,
  FireStatus,
  ConditionType,
  TaskRunnerStatus,
} from '../types'
import styles from './SchedulesPage.module.css'

const STATUS_POLL_MS = 15000

type EnabledFilter = 'all' | 'enabled' | 'disabled'

function fireBadge(status: FireStatus | 'never') {
  const map: Record<string, { cls: string; label: string }> = {
    queued: { cls: styles.bRun, label: 'fired' },
    notified: { cls: styles.bRun, label: 'notified' },
    claimed: { cls: styles.bRun, label: 'running' },
    failed_to_create: { cls: styles.bFail, label: 'failed' },
    failed_to_run: { cls: styles.bFail, label: 'failed' },
    abandoned: { cls: styles.bAband, label: 'abandoned' },
    skipped: { cls: styles.bSkip, label: 'skipped' },
    never: { cls: styles.bNever, label: 'never fired' },
  }
  const m = map[status] ?? map.never
  return (
    <span class={clsx(styles.badge, m.cls)}>
      <span class={styles.dot} />
      {m.label}
    </span>
  )
}

function lastFireStatus(t: Trigger): FireStatus | 'never' {
  if (t.last_fire) return t.last_fire.status
  const f = t.recent_fires?.[0]
  return f ? f.status : 'never'
}

/** Compact one-line summary of the condition for a list row. */
function triggerMeta(t: Trigger): string {
  const debounceMin = Math.round(t.debounce_seconds / 60)
  return `${t.condition_type}  ·  debounce ${debounceMin}m`
}

export function TriggersPage() {
  useDocumentTitle('Triggers')
  const [, setLocation] = useLocation()
  const { showToast } = useToast()

  const [triggers, setTriggers] = useState<Trigger[]>([])
  const [conditionTypes, setConditionTypes] = useState<ConditionType[]>([])
  const [status, setStatus] = useState<TaskRunnerStatus | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [enabledFilter, setEnabledFilter] = useState<EnabledFilter>('all')

  const [selId, setSelId] = useState<string | null>(null)
  const [detail, setDetail] = useState<Trigger | null>(null)
  const [creating, setCreating] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<Trigger | null>(null)
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const autoSelectedRef = useRef(false)

  const fetchList = useCallback(async () => {
    try {
      const [list, st, ct] = await Promise.all([
        listTriggers({ limit: 200 }),
        getTaskRunnerStatus().catch(() => null),
        listConditionTypes().catch(() => ({ condition_types: [] })),
      ])
      setTriggers(list.triggers)
      if (st) setStatus(st)
      setConditionTypes(ct.condition_types)
      if (!autoSelectedRef.current && list.triggers.length > 0) {
        autoSelectedRef.current = true
        setSelId(prev => (prev == null && !creating ? list.triggers[0].id : prev))
      }
    } catch {
      /* surfaced via empty state */
    } finally {
      setLoaded(true)
    }
  }, [creating])

  useEffect(() => { fetchList() }, [fetchList])

  useEffect(() => {
    pollRef.current = setInterval(() => {
      getTaskRunnerStatus().then(setStatus).catch(() => {})
    }, STATUS_POLL_MS)
    return () => { if (pollRef.current) clearInterval(pollRef.current) }
  }, [])

  useEffect(() => {
    if (!selId) { setDetail(null); return }
    let cancelled = false
    getTrigger(selId)
      .then(({ trigger }) => { if (!cancelled) setDetail(trigger) })
      .catch(() => { if (!cancelled) setDetail(null) })
    return () => { cancelled = true }
  }, [selId])

  const rows = triggers.filter(t =>
    enabledFilter === 'enabled' ? t.enabled :
    enabledFilter === 'disabled' ? !t.enabled : true
  )
  const enabledCount = triggers.filter(t => t.enabled).length

  const refreshRow = useCallback(async (id: string) => {
    try {
      const { trigger } = await getTrigger(id)
      setTriggers(prev => prev.map(t => (t.id === id ? { ...t, ...trigger } : t)))
      if (selId === id) setDetail(trigger)
    } catch { /* ignore */ }
  }, [selId])

  const handleToggle = useCallback(async (t: Trigger) => {
    const next = !t.enabled
    setTriggers(prev => prev.map(x => (x.id === t.id ? { ...x, enabled: next } : x)))
    try {
      await updateTrigger(t.id, { enabled: next })
    } catch {
      showToast('Failed to update trigger')
      setTriggers(prev => prev.map(x => (x.id === t.id ? { ...x, enabled: t.enabled } : x)))
    }
  }, [showToast])

  const handleEvaluate = useCallback(async (t: Trigger) => {
    try {
      const res = await evaluateTrigger(t.id)
      if (res.match_count === 0) {
        showToast('No matches right now')
        return
      }
      // Name the matched entities (session nicknames) so the dry-run says which
      // sessions would fire, not just how many. Fall back to the raw dedupe key
      // for non-session conditions that have no label.
      const names = res.matches
        .map(m => m.label ?? m.dedupe_key)
        .join(', ')
      const head = `${res.match_count} match${res.match_count === 1 ? '' : 'es'} — would fire (dry-run, nothing fired)`
      showToast(names ? `${head}: ${names}` : head)
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Evaluate failed')
    }
  }, [showToast])

  const handleDelete = useCallback(async () => {
    if (!deleteTarget) return
    try {
      await deleteTrigger(deleteTarget.id)
      showToast('Trigger deleted')
      if (selId === deleteTarget.id) setSelId(null)
      setTriggers(prev => prev.filter(t => t.id !== deleteTarget.id))
    } catch { showToast('Failed to delete trigger') }
    finally { setDeleteTarget(null) }
  }, [deleteTarget, selId, showToast])

  if (!loaded) {
    return (
      <div class={styles.page}>
        <div class={styles.loading}><Loader size={16} class={styles.spinning} /> Loading...</div>
      </div>
    )
  }

  const runnerLive = status?.enabled ?? false
  const stuckCount = status?.stuckClaimCount ?? 0

  return (
    <div class={styles.page}>
      <PageHeader
        title="Triggers"
        breadcrumbs={[{ label: 'Kdag', href: '/kdag' }]}
        hideTitle
      />
      <div class={styles.header}>
        <div class={styles.headerIntro}>
          <h1 class={styles.title}>Triggers</h1>
          <p class={styles.subtitle}>Condition-driven launchers that fire kdag jobs when something becomes true</p>
        </div>
        <button
          class={clsx(styles.btn, styles.btnPrimary)}
          onClick={() => { setCreating(true); setSelId(null) }}
        >
          <Plus size={14} /> New trigger
        </button>
      </div>

      <div class={styles.runline}>
        <div class={clsx(styles.runItem, !runnerLive && styles.runDown)}>
          <span class={clsx(styles.heart, !runnerLive && styles.dead)} />
          Task runner <b>{runnerLive ? 'live' : 'down'}</b>
        </div>
        {status?.lastTickFinishedAt && (
          <div class={styles.runItem}>Last tick <b>{formatRelativeTime(status.lastTickFinishedAt)}</b></div>
        )}
        <div class={styles.runItem}>Interval <b>{Math.round((status?.intervalMs ?? 30000) / 1000)}s</b></div>
        <div
          class={clsx(styles.runItem, styles.stuck, stuckCount > 0 && styles.warn)}
          onClick={() => setLocation('/kdag/jobs')}
          title="Fires stuck in 'claimed' past the sweep threshold"
        >
          {stuckCount > 0 && <AlertTriangle size={12} />}
          Stuck claims <b>{stuckCount}</b>
        </div>
      </div>

      <div class={styles.filterBar}>
        <button class={clsx(styles.pill, enabledFilter === 'all' && styles.pillSelected)} onClick={() => setEnabledFilter('all')}>
          All <span class={styles.pillCount}>{triggers.length}</span>
        </button>
        <button class={clsx(styles.pill, enabledFilter === 'enabled' && styles.pillSelected)} onClick={() => setEnabledFilter('enabled')}>
          Enabled <span class={styles.pillCount}>{enabledCount}</span>
        </button>
        <button class={clsx(styles.pill, enabledFilter === 'disabled' && styles.pillSelected)} onClick={() => setEnabledFilter('disabled')}>
          Off <span class={styles.pillCount}>{triggers.length - enabledCount}</span>
        </button>
      </div>

      <div class={styles.split}>
        <div class={styles.pane}>
          <div class={styles.paneHead}><span>Triggers ({triggers.length})</span></div>
          <div class={styles.paneBody}>
            {rows.length === 0 ? (
              <div class={styles.empty}>
                {triggers.length === 0
                  ? 'No triggers yet. Agents create these via the create_trigger MCP tool, or use New trigger.'
                  : 'No triggers match this filter.'}
              </div>
            ) : (
              <div class={styles.list}>
                {rows.map(t => (
                  <div
                    key={t.id}
                    class={clsx(styles.row, !t.enabled && styles.rowDisabled, t.id === selId && styles.rowSel)}
                    onClick={() => { setSelId(t.id); setCreating(false) }}
                  >
                    <button
                      class={clsx(styles.toggle, t.enabled && styles.on)}
                      title="Enable / disable"
                      onClick={(e) => { e.stopPropagation(); handleToggle(t) }}
                    />
                    <div>
                      <div class={styles.rowName}>
                        {t.name}
                        {/* Plan 019ea8cb: surface enabled-but-unhealthy distinctly
                            from disabled. Stays out of the rowDisabled gray-out so
                            the user sees their intent (enabled) is preserved. */}
                        {t.enabled && !t.is_healthy && (
                          <span
                            class={styles.unhealthyBadge}
                            title={t.last_eval_error ?? 'Evaluator failed on the last tick'}
                          >
                            unhealthy
                          </span>
                        )}
                      </div>
                      <div class={styles.rowMeta}>{triggerMeta(t)}</div>
                    </div>
                    <div>{fireBadge(lastFireStatus(t))}</div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        <div class={styles.pane}>
          {creating ? (
            <TriggerForm
              key="create"
              mode="create"
              conditionTypes={conditionTypes}
              onCancel={() => setCreating(false)}
              onSaved={async (t) => {
                setCreating(false)
                await fetchList()
                setSelId(t.id)
                showToast('Trigger created')
              }}
            />
          ) : detail ? (
            <TriggerDetail
              key={detail.id}
              trigger={detail}
              conditionTypes={conditionTypes}
              onEvaluate={() => handleEvaluate(detail)}
              onDelete={() => setDeleteTarget(detail)}
              onSaved={async (t) => { await refreshRow(t.id); showToast('Trigger updated') }}
              onOpenJob={(jobId) => setLocation(`/kdag/jobs/${jobId}`)}
            />
          ) : (
            <>
              <div class={styles.paneHead}><span>Detail</span></div>
              <div class={styles.empty}>Select a trigger to see its condition and recent fires.</div>
            </>
          )}
        </div>
      </div>

      {deleteTarget && (
        <ConfirmModal
          title="Delete trigger"
          message={`Delete "${deleteTarget.name}"? This removes the trigger and its fire history. Jobs it already created are kept.`}
          confirmLabel="Delete"
          onConfirm={handleDelete}
          onCancel={() => setDeleteTarget(null)}
        />
      )}
    </div>
  )
}

/* ── Detail view ── */

function TriggerDetail(props: {
  trigger: Trigger
  conditionTypes: ConditionType[]
  onEvaluate: () => void
  onDelete: () => void
  onSaved: (t: Trigger) => void
  onOpenJob: (jobId: string) => void
}) {
  const { trigger: t } = props
  const [editing, setEditing] = useState(false)
  const [showJson, setShowJson] = useState(false)
  const { showToast } = useToast()

  const handleNotifyToggle = useCallback(async () => {
    const next = !t.notify_on_completion
    // Optimistic: caller stores triggers list and detail; bubble up via onSaved.
    props.onSaved({ ...t, notify_on_completion: next })
    try {
      const res = await updateTrigger(t.id, { notify_on_completion: next })
      props.onSaved(res.trigger)
    } catch {
      showToast('Failed to update notify_on_completion')
      props.onSaved({ ...t, notify_on_completion: t.notify_on_completion })
    }
  }, [t, props, showToast])

  if (editing) {
    return (
      <TriggerForm
        mode="edit"
        trigger={t}
        conditionTypes={props.conditionTypes}
        onCancel={() => setEditing(false)}
        onSaved={(updated) => { setEditing(false); props.onSaved(updated) }}
      />
    )
  }

  const debounceMin = Math.round(t.debounce_seconds / 60)

  return (
    <>
      <div class={styles.paneHead}><span>Trigger detail</span></div>
      <div class={styles.paneBody}>
        <div class={styles.detailHead}>
          <div class={styles.detailName}>{t.name}</div>
        </div>

        {t.description && (
          <div class={styles.field}><label>Description</label><div class={styles.val}>{t.description}</div></div>
        )}
        <div class={styles.field}><label>Condition</label><div class={styles.val}>{t.condition_type}</div></div>
        <div class={styles.field}>
          <label>Action</label>
          <div class={styles.val}>
            {t.action_type === 'notification'
              ? 'Notification — raises an in-app advisory (no job created)'
              : 'Kdag job — creates and runs a job per match'}
          </div>
        </div>
        {t.condition_type === 'session_context_threshold' && (
          <div class={styles.field}>
            <label>Context threshold</label>
            <div class={styles.val} data-testid="trigger-detail--threshold-tokens">
              {typeof t.condition_config?.threshold_tokens === 'number'
                ? `${t.condition_config.threshold_tokens.toLocaleString()} tokens`
                : '650,000 tokens (default)'}
            </div>
            <div class={styles.hint}>
              Absolute token count. Distinct from the percentage tiers in Settings → Notifications.
            </div>
          </div>
        )}
        <div class={styles.field}>
          <label>Condition config</label>
          <pre class={styles.jsonBlock}>{JSON.stringify(t.condition_config, null, 2)}</pre>
        </div>
        {/* Plan 019ea8cb: surface worker-recorded health state so the user
            can see WHY their enabled trigger isn't firing without having to
            tail the API log. The trigger self-heals on the next successful
            evaluator tick — no manual toggle required. */}
        <div class={styles.field}>
          <label>Health</label>
          {t.is_healthy ? (
            <div class={styles.val}>
              <span class={styles.healthOk}>✓ healthy</span>
              {' — evaluator succeeded on the most recent tick.'}
            </div>
          ) : (
            <>
              <div class={styles.val}>
                <span class={styles.healthBad}>⚠ unhealthy</span>
                {t.last_eval_error_at && (
                  <> · last failed {new Date(t.last_eval_error_at).toLocaleString()}</>
                )}
                {t.consecutive_eval_errors > 1 && (
                  <> · {t.consecutive_eval_errors} consecutive failures</>
                )}
              </div>
              {t.last_eval_error && (
                <pre class={styles.jsonBlock}>{t.last_eval_error}</pre>
              )}
              <div class={styles.val} style={{ marginTop: '6px', opacity: 0.7, fontSize: '12px' }}>
                Self-heals on the next successful evaluator tick. Edit the condition_config above to retry sooner.
              </div>
            </>
          )}
        </div>
        <div class={styles.field}><label>Debounce</label><div class={styles.val}>{t.debounce_seconds}s ({debounceMin}m per match)</div></div>
        <div class={styles.field}>
          <label>Notify on completion</label>
          <label class={styles.inlineToggleRow}>
            <button
              type="button"
              role="switch"
              aria-checked={t.notify_on_completion}
              class={clsx(styles.toggle, t.notify_on_completion && styles.on)}
              onClick={handleNotifyToggle}
              title={t.notify_on_completion ? 'Notifications on' : 'Notifications off'}
            />
            <span class={styles.val}>
              {t.notify_on_completion
                ? 'Raises an in-app notification on completion and failure.'
                : 'Silenced — no notification for this trigger.'}
            </span>
          </label>
        </div>
        {t.action_type === 'kdag_job' && (
          <div class={styles.field}>
            <label>kdag job request (authored by agent · read-only)</label>
            <div class={styles.collapse} onClick={() => setShowJson(v => !v)}>
              {showJson ? '▾ hide' : '▸ show'} request JSON
            </div>
            {showJson && <pre class={styles.jsonBlock}>{JSON.stringify(t.kdag_job_request, null, 2)}</pre>}
          </div>
        )}

        <div class={styles.field}>
          <label>Recent fires</label>
          {t.recent_fires && t.recent_fires.length > 0 ? (
            <div class={styles.fires}>
              {t.recent_fires.map((f: TriggerFire) => (
                <div key={f.id} class={styles.fire}>
                  {fireBadge(f.status)}
                  <span class={styles.fireWhen}>{f.dedupe_key}</span>
                  {f.job_id ? (
                    <a class={styles.fireLink} href={`/kdag/jobs/${f.job_id}`} onClick={(e) => { e.preventDefault(); props.onOpenJob(f.job_id!) }}>
                      view job
                    </a>
                  ) : f.error ? (
                    <span class={styles.fireErr} title={f.error}>error</span>
                  ) : (
                    <span class={styles.fireWhen}>—</span>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <div class={styles.empty} style={{ padding: '18px 0' }}>No fires yet.</div>
          )}
        </div>

        <div class={styles.dactions}>
          <button class={clsx(styles.btn, styles.btnSm)} onClick={() => setEditing(true)}>Edit</button>
          <button class={clsx(styles.btn, styles.btnSm)} onClick={props.onEvaluate}>
            <Zap size={12} /> Evaluate
          </button>
          <button class={clsx(styles.btn, styles.btnSm, styles.btnDanger)} style={{ marginLeft: 'auto' }} onClick={props.onDelete}>
            <Trash2 size={12} /> Delete
          </button>
        </div>
      </div>
    </>
  )
}

/* ── Create / edit form ── */

function TriggerForm(props: {
  mode: 'create' | 'edit'
  trigger?: Trigger
  conditionTypes: ConditionType[]
  onCancel: () => void
  onSaved: (t: Trigger) => void
}) {
  const t = props.trigger
  // Notification (advisory) triggers have no kdag_job_request. They are created
  // from a seed; the form here only edits their condition_config / debounce /
  // name / description and never sends a job request (the API rejects one).
  const isNotification = t?.action_type === 'notification'
  const firstType = props.conditionTypes[0]?.type ?? 'archived_snapshot_count_per_session'
  const [name, setName] = useState(t?.name ?? '')
  const [description, setDescription] = useState(t?.description ?? '')
  const [conditionType, setConditionType] = useState(t?.condition_type ?? firstType)
  const [conditionConfig, setConditionConfig] = useState(
    JSON.stringify(t?.condition_config ?? { scope: 'all-active', threshold_tokens: 100000 }, null, 2)
  )
  // threshold_tokens is the level gate for session_context_threshold. It used to
  // be reachable only by hand-editing the JSON blob below, which is how the live
  // value drifted to 548k with nobody able to find where it was set. Surface it
  // as a real field, kept in sync with the JSON in both directions.
  const [debounceSeconds, setDebounceSeconds] = useState(String(t?.debounce_seconds ?? 1800))
  const [jobRequest, setJobRequest] = useState(
    JSON.stringify(t?.kdag_job_request ?? { job_type: 'session_summary', mode: 'incremental' }, null, 2)
  )
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  // Only this condition type has a token level gate; other conditions keep the
  // JSON-only form.
  const hasThresholdField = conditionType === 'session_context_threshold'

  const parsedCfg = (() => {
    try { return JSON.parse(conditionConfig) as Record<string, unknown> } catch { return null }
  })()
  // Blank when the JSON is mid-edit/invalid or the key is absent — the field
  // must never invent a number the config does not actually contain.
  const thresholdValue =
    parsedCfg && typeof parsedCfg.threshold_tokens === 'number'
      ? String(parsedCfg.threshold_tokens)
      : ''

  /** Write the field back into the JSON config, preserving every other key.
   *  Clearing the field removes threshold_tokens so the evaluator default
   *  applies, rather than pinning it to 0. */
  const setThreshold = (raw: string) => {
    if (!parsedCfg) return
    const next = { ...parsedCfg }
    const trimmed = raw.trim()
    if (trimmed === '') {
      delete next.threshold_tokens
    } else {
      const n = Number(trimmed)
      if (!Number.isFinite(n)) return
      next.threshold_tokens = n
    }
    setConditionConfig(JSON.stringify(next, null, 2))
  }

  const handleSave = async () => {
    setError(null)
    if (!name.trim()) { setError('Name is required'); return }
    const debounce = parseInt(debounceSeconds, 10)
    if (!Number.isInteger(debounce) || debounce <= 0) { setError('Debounce must be a positive number of seconds'); return }
    let cfg: Record<string, unknown>
    try { cfg = JSON.parse(conditionConfig) } catch { setError('Condition config must be valid JSON'); return }
    if (cfg.threshold_tokens !== undefined) {
      const th = cfg.threshold_tokens
      if (typeof th !== 'number' || !Number.isFinite(th) || th <= 0) {
        setError('Threshold must be a positive number of tokens'); return
      }
    }
    let req: Record<string, unknown> | undefined
    if (!isNotification) {
      try { req = JSON.parse(jobRequest) } catch { setError('kdag job request must be valid JSON'); return }
    }

    setSaving(true)
    try {
      const body = {
        name: name.trim(),
        description: description.trim() || undefined,
        condition_type: conditionType,
        condition_config: cfg,
        debounce_seconds: debounce,
        // Notification triggers carry no job request — omit it so the API
        // doesn't reject the edit.
        ...(isNotification ? {} : { kdag_job_request: req }),
      }
      if (props.mode === 'create') {
        const { trigger } = await createTrigger(body)
        props.onSaved(trigger)
      } else {
        const { trigger } = await updateTrigger(t!.id, body)
        props.onSaved(trigger)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Save failed')
    } finally { setSaving(false) }
  }

  const selectedDesc = props.conditionTypes.find(c => c.type === conditionType)?.description

  return (
    <>
      <div class={styles.paneHead}><span>{props.mode === 'create' ? 'New trigger' : 'Edit trigger'}</span></div>
      <div class={styles.paneBody}>
        <div class={styles.field}>
          <label>Name</label>
          <input class={styles.input} value={name} onInput={(e) => setName((e.target as HTMLInputElement).value)} placeholder="Auto-summarize sessions over 100k tokens" />
        </div>
        <div class={styles.field}>
          <label>Description (optional)</label>
          <input class={styles.input} value={description} onInput={(e) => setDescription((e.target as HTMLInputElement).value)} />
        </div>
        <div class={styles.field}>
          <label>Condition</label>
          <select class={styles.select} value={conditionType} onChange={(e) => setConditionType((e.target as HTMLSelectElement).value)}>
            {props.conditionTypes.length === 0 && <option value={conditionType}>{conditionType}</option>}
            {props.conditionTypes.map(c => <option key={c.type} value={c.type}>{c.type}</option>)}
          </select>
          {selectedDesc && <div class={styles.hint}>{selectedDesc}</div>}
        </div>
        {hasThresholdField && (
          <div class={styles.field}>
            <label>Context threshold (tokens)</label>
            <input
              class={clsx(styles.input, styles.mono)}
              value={thresholdValue}
              disabled={parsedCfg === null}
              onInput={(e) => setThreshold((e.target as HTMLInputElement).value)}
              placeholder="650000"
              data-testid="trigger-form--threshold-tokens"
            />
            <div class={styles.hint}>
              {parsedCfg === null
                ? 'Fix the JSON below to edit this field.'
                : 'Absolute token count at which the advisory arms. Separate from Settings → Notifications, which alerts on percentage tiers of the window. Leave blank for the default (650,000).'}
            </div>
          </div>
        )}
        <div class={styles.field}>
          <label>Condition config (JSON)</label>
          <textarea
            class={clsx(styles.input, styles.mono)}
            rows={4}
            value={conditionConfig}
            onInput={(e) => setConditionConfig((e.target as HTMLTextAreaElement).value)}
            spellcheck={false}
          />
        </div>
        <div class={styles.field}>
          <label>Debounce (seconds per match)</label>
          <input class={clsx(styles.input, styles.mono)} value={debounceSeconds} onInput={(e) => setDebounceSeconds((e.target as HTMLInputElement).value)} placeholder="1800" />
        </div>
        {isNotification ? (
          <div class={styles.field}>
            <label>Action</label>
            <div class={styles.hint}>Notification (advisory) trigger — raises an in-app alert, no job. Edit its condition and debounce here.</div>
          </div>
        ) : (
          <div class={styles.field}>
            <label>kdag job request (JSON template)</label>
            <textarea
              class={clsx(styles.input, styles.mono)}
              rows={5}
              value={jobRequest}
              onInput={(e) => setJobRequest((e.target as HTMLTextAreaElement).value)}
              spellcheck={false}
            />
            <div class={styles.hint}>Must resolve to a job definition. The evaluator merges per-match fields (e.g. session_id) on top.</div>
          </div>
        )}

        {error && <div class={clsx(styles.hint, styles.hintErr)}>{error}</div>}

        <div class={styles.dactions}>
          <button class={clsx(styles.btn, styles.btnSm, styles.btnPrimary)} disabled={saving} onClick={handleSave}>
            {saving ? 'Saving…' : props.mode === 'create' ? 'Create trigger' : 'Save changes'}
          </button>
          <button class={clsx(styles.btn, styles.btnSm)} disabled={saving} onClick={props.onCancel}>Cancel</button>
        </div>
      </div>
    </>
  )
}
