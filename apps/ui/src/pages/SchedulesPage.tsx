import { useState, useEffect, useCallback, useRef } from 'preact/hooks'
import { useLocation } from 'wouter-preact'
import { Loader, Play, Plus, Trash2, AlertTriangle } from 'lucide-preact'
import clsx from 'clsx'
import { PageHeader } from '../components/layout'
import { useToast, ConfirmModal } from '../components/ui'
import { useDocumentTitle } from '../hooks'
import { formatRelativeTime } from '../lib/format'
import {
  listSchedules,
  getSchedule,
  createSchedule,
  updateSchedule,
  deleteSchedule,
  runScheduleNow,
  getTaskRunnerStatus,
} from '../lib/api'
import type {
  Schedule,
  ScheduleFire,
  FireStatus,
  MisfirePolicy,
  TaskRunnerStatus,
} from '../types'
import styles from './SchedulesPage.module.css'

const STATUS_POLL_MS = 15000

type EnabledFilter = 'all' | 'enabled' | 'disabled'

const CRON_PRESETS: { label: string; cron: string }[] = [
  { label: 'Daily 3am', cron: '0 3 * * *' },
  { label: 'Hourly', cron: '0 * * * *' },
  { label: 'Weekly Mon 9am', cron: '0 9 * * 1' },
  { label: 'Every 15 min', cron: '*/15 * * * *' },
]

const MISFIRE_OPTIONS: { value: MisfirePolicy; label: string }[] = [
  { value: 'fire_once', label: 'fire_once — collapse misses into one' },
  { value: 'skip', label: 'skip — drop stale occurrences' },
  { value: 'catch_up', label: 'catch_up — replay each missed occurrence' },
]

function fireBadge(status: FireStatus | 'never') {
  const map: Record<string, { cls: string; label: string }> = {
    queued: { cls: styles.bRun, label: 'fired' },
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

/** Last-fire status for a list row — list rows carry `last_fire`; detail also has recent_fires. */
function lastFireStatus(s: Schedule): FireStatus | 'never' {
  if (s.last_fire) return s.last_fire.status
  const f = s.recent_fires?.[0]
  return f ? f.status : 'never'
}

/** Compact one-line summary of cron + target definition for a list row. */
function scheduleMeta(s: Schedule): string {
  return `${s.cron_expression}  ·  ${s.timezone}`
}

export function SchedulesPage() {
  useDocumentTitle('Schedules')
  const [, setLocation] = useLocation()
  const { showToast } = useToast()

  const [schedules, setSchedules] = useState<Schedule[]>([])
  const [status, setStatus] = useState<TaskRunnerStatus | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [enabledFilter, setEnabledFilter] = useState<EnabledFilter>('all')

  const [selId, setSelId] = useState<string | null>(null)
  const [detail, setDetail] = useState<Schedule | null>(null)
  const [creating, setCreating] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<Schedule | null>(null)
  const [busy, setBusy] = useState(false)
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null)

  const autoSelectedRef = useRef(false)

  const fetchList = useCallback(async () => {
    try {
      const [list, st] = await Promise.all([
        listSchedules({ limit: 200 }),
        getTaskRunnerStatus().catch(() => null),
      ])
      setSchedules(list.schedules)
      if (st) setStatus(st)
      // Auto-select the first schedule once on initial load so the detail pane
      // is populated. Don't fight a user who's already selecting or creating.
      if (!autoSelectedRef.current && list.schedules.length > 0) {
        autoSelectedRef.current = true
        setSelId(prev => (prev == null && !creating ? list.schedules[0].id : prev))
      }
    } catch {
      /* surfaced via empty state */
    } finally {
      setLoaded(true)
    }
  }, [creating])

  useEffect(() => { fetchList() }, [fetchList])

  // Light status poll so the runner heartbeat + stuck count stay current.
  useEffect(() => {
    pollRef.current = setInterval(() => {
      getTaskRunnerStatus().then(setStatus).catch(() => {})
    }, STATUS_POLL_MS)
    return () => { if (pollRef.current) clearInterval(pollRef.current) }
  }, [])

  // Load full detail (with recent_fires) when a row is selected.
  useEffect(() => {
    if (!selId) { setDetail(null); return }
    let cancelled = false
    getSchedule(selId)
      .then(({ schedule }) => { if (!cancelled) setDetail(schedule) })
      .catch(() => { if (!cancelled) setDetail(null) })
    return () => { cancelled = true }
  }, [selId])

  const rows = schedules.filter(s =>
    enabledFilter === 'enabled' ? s.enabled :
    enabledFilter === 'disabled' ? !s.enabled : true
  )
  const enabledCount = schedules.filter(s => s.enabled).length

  const refreshRow = useCallback(async (id: string) => {
    try {
      const { schedule } = await getSchedule(id)
      setSchedules(prev => prev.map(s => (s.id === id ? { ...s, ...schedule } : s)))
      if (selId === id) setDetail(schedule)
    } catch { /* ignore */ }
  }, [selId])

  const handleToggle = useCallback(async (s: Schedule) => {
    const next = !s.enabled
    setSchedules(prev => prev.map(x => (x.id === s.id ? { ...x, enabled: next } : x)))
    try {
      await updateSchedule(s.id, { enabled: next })
    } catch {
      showToast('Failed to update schedule')
      setSchedules(prev => prev.map(x => (x.id === s.id ? { ...x, enabled: s.enabled } : x)))
    }
  }, [showToast])

  const handleRunNow = useCallback(async (s: Schedule) => {
    setBusy(true)
    try {
      const res = await runScheduleNow(s.id)
      showToast('Fired — job queued')
      await refreshRow(s.id)
      if (res.job_id) setLocation(`/kdag/jobs/${res.job_id}`)
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Run failed')
      await refreshRow(s.id)
    } finally { setBusy(false) }
  }, [refreshRow, setLocation, showToast])

  const handleDelete = useCallback(async () => {
    if (!deleteTarget) return
    try {
      await deleteSchedule(deleteTarget.id)
      showToast('Schedule deleted')
      if (selId === deleteTarget.id) setSelId(null)
      setSchedules(prev => prev.filter(s => s.id !== deleteTarget.id))
    } catch { showToast('Failed to delete schedule') }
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
        title="Schedules"
        breadcrumbs={[{ label: 'Kdag', href: '/kdag' }]}
        hideTitle
      />
      <div class={styles.header}>
        <div class={styles.headerIntro}>
          <h1 class={styles.title}>Schedules</h1>
          <p class={styles.subtitle}>Cron-driven launchers that fire kdag jobs in the background</p>
        </div>
        <button
          class={clsx(styles.btn, styles.btnPrimary)}
          onClick={() => { setCreating(true); setSelId(null) }}
        >
          <Plus size={14} /> New schedule
        </button>
      </div>

      {/* Runner status line */}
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

      {/* Filter pills */}
      <div class={styles.filterBar}>
        <button class={clsx(styles.pill, enabledFilter === 'all' && styles.pillSelected)} onClick={() => setEnabledFilter('all')}>
          All <span class={styles.pillCount}>{schedules.length}</span>
        </button>
        <button class={clsx(styles.pill, enabledFilter === 'enabled' && styles.pillSelected)} onClick={() => setEnabledFilter('enabled')}>
          Enabled <span class={styles.pillCount}>{enabledCount}</span>
        </button>
        <button class={clsx(styles.pill, enabledFilter === 'disabled' && styles.pillSelected)} onClick={() => setEnabledFilter('disabled')}>
          Off <span class={styles.pillCount}>{schedules.length - enabledCount}</span>
        </button>
      </div>

      <div class={styles.split}>
        {/* Left: list */}
        <div class={styles.pane}>
          <div class={styles.paneHead}><span>Schedules ({schedules.length})</span></div>
          <div class={styles.paneBody}>
            {rows.length === 0 ? (
              <div class={styles.empty}>
                {schedules.length === 0
                  ? 'No schedules yet. Agents create these via the create_schedule MCP tool, or use New schedule.'
                  : 'No schedules match this filter.'}
              </div>
            ) : (
              <div class={styles.list}>
                {rows.map(s => (
                  <div
                    key={s.id}
                    class={clsx(styles.row, !s.enabled && styles.rowDisabled, s.id === selId && styles.rowSel)}
                    onClick={() => { setSelId(s.id); setCreating(false) }}
                  >
                    <button
                      class={clsx(styles.toggle, s.enabled && styles.on)}
                      title="Enable / disable"
                      onClick={(e) => { e.stopPropagation(); handleToggle(s) }}
                    />
                    <div>
                      <div class={styles.rowName}>{s.name}</div>
                      <div class={styles.rowMeta}>{scheduleMeta(s)}</div>
                    </div>
                    <div>{fireBadge(lastFireStatus(s))}</div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Right: detail or create form */}
        <div class={styles.pane}>
          {creating ? (
            <ScheduleForm
              key="create"
              mode="create"
              onCancel={() => setCreating(false)}
              onSaved={async (s) => {
                setCreating(false)
                await fetchList()
                setSelId(s.id)
                showToast('Schedule created')
              }}
            />
          ) : detail ? (
            <ScheduleDetail
              key={detail.id}
              schedule={detail}
              busy={busy}
              onRunNow={() => handleRunNow(detail)}
              onDelete={() => setDeleteTarget(detail)}
              onSaved={async (s) => { await refreshRow(s.id); showToast('Schedule updated') }}
              onOpenJob={(jobId) => setLocation(`/kdag/jobs/${jobId}`)}
            />
          ) : (
            <>
              <div class={styles.paneHead}><span>Detail</span></div>
              <div class={styles.empty}>Select a schedule to see its config and recent fires.</div>
            </>
          )}
        </div>
      </div>

      {deleteTarget && (
        <ConfirmModal
          title="Delete schedule"
          message={`Delete "${deleteTarget.name}"? This removes the schedule and its fire history. Jobs it already created are kept.`}
          confirmLabel="Delete"
          onConfirm={handleDelete}
          onCancel={() => setDeleteTarget(null)}
        />
      )}
    </div>
  )
}

/* ── Detail view ── */

function ScheduleDetail(props: {
  schedule: Schedule
  busy: boolean
  onRunNow: () => void
  onDelete: () => void
  onSaved: (s: Schedule) => void
  onOpenJob: (jobId: string) => void
}) {
  const { schedule: s, busy } = props
  const [editing, setEditing] = useState(false)
  const [showJson, setShowJson] = useState(false)

  if (editing) {
    return (
      <ScheduleForm
        mode="edit"
        schedule={s}
        onCancel={() => setEditing(false)}
        onSaved={(updated) => { setEditing(false); props.onSaved(updated) }}
      />
    )
  }

  return (
    <>
      <div class={styles.paneHead}><span>Schedule detail</span></div>
      <div class={styles.paneBody}>
        <div class={styles.detailHead}>
          <div class={styles.detailName}>{s.name}</div>
        </div>

        {s.description && (
          <div class={styles.field}><label>Description</label><div class={styles.val}>{s.description}</div></div>
        )}
        <div class={styles.field}><label>Cron expression</label><div class={styles.val}>{s.cron_expression}  ({s.timezone})</div></div>
        <div class={styles.field}><label>Next run</label><div class={styles.val}>{new Date(s.next_run_at).toLocaleString()} · {formatRelativeTime(s.next_run_at)}</div></div>
        <div class={styles.field}><label>Misfire policy</label><div class={styles.val}>{s.misfire_policy}{s.misfire_policy === 'catch_up' ? ` (max ${s.catch_up_max})` : ''}</div></div>
        <div class={styles.field}>
          <label>kdag job request (authored by agent · read-only)</label>
          <div class={styles.collapse} onClick={() => setShowJson(v => !v)}>
            {showJson ? '▾ hide' : '▸ show'} request JSON
          </div>
          {showJson && <pre class={styles.jsonBlock}>{JSON.stringify(s.kdag_job_request, null, 2)}</pre>}
        </div>

        <div class={styles.field}>
          <label>Recent fires</label>
          {s.recent_fires && s.recent_fires.length > 0 ? (
            <div class={styles.fires}>
              {s.recent_fires.map((f: ScheduleFire) => (
                <div key={f.id} class={styles.fire}>
                  {fireBadge(f.status)}
                  <span class={styles.fireWhen}>{formatRelativeTime(f.occurrence_at)}</span>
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
          <button class={clsx(styles.btn, styles.btnSm)} disabled={busy} onClick={props.onRunNow}>
            <Play size={12} /> Run now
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

function ScheduleForm(props: {
  mode: 'create' | 'edit'
  schedule?: Schedule
  onCancel: () => void
  onSaved: (s: Schedule) => void
}) {
  const s = props.schedule
  const [name, setName] = useState(s?.name ?? '')
  const [description, setDescription] = useState(s?.description ?? '')
  const [cron, setCron] = useState(s?.cron_expression ?? '0 3 * * *')
  const [timezone, setTimezone] = useState(s?.timezone ?? 'UTC')
  const [misfire, setMisfire] = useState<MisfirePolicy>(s?.misfire_policy ?? 'fire_once')
  const [jobRequest, setJobRequest] = useState(
    JSON.stringify(s?.kdag_job_request ?? { job_type: 'session_summary', mode: 'v2' }, null, 2)
  )
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const handleSave = async () => {
    setError(null)
    if (!name.trim()) { setError('Name is required'); return }
    if (!cron.trim()) { setError('Cron expression is required'); return }
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(jobRequest)
    } catch {
      setError('kdag job request must be valid JSON')
      return
    }
    setSaving(true)
    try {
      if (props.mode === 'create') {
        const { schedule } = await createSchedule({
          name: name.trim(),
          description: description.trim() || undefined,
          cron_expression: cron.trim(),
          timezone: timezone.trim() || 'UTC',
          misfire_policy: misfire,
          kdag_job_request: parsed,
        })
        props.onSaved(schedule)
      } else {
        const { schedule } = await updateSchedule(s!.id, {
          name: name.trim(),
          description: description.trim() || undefined,
          cron_expression: cron.trim(),
          timezone: timezone.trim() || 'UTC',
          misfire_policy: misfire,
          kdag_job_request: parsed,
        })
        props.onSaved(schedule)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Save failed')
    } finally { setSaving(false) }
  }

  return (
    <>
      <div class={styles.paneHead}><span>{props.mode === 'create' ? 'New schedule' : 'Edit schedule'}</span></div>
      <div class={styles.paneBody}>
        <div class={styles.field}>
          <label>Name</label>
          <input class={styles.input} value={name} onInput={(e) => setName((e.target as HTMLInputElement).value)} placeholder="Nightly session summary sweep" />
        </div>
        <div class={styles.field}>
          <label>Description (optional)</label>
          <input class={styles.input} value={description} onInput={(e) => setDescription((e.target as HTMLInputElement).value)} />
        </div>
        <div class={styles.field}>
          <label>Cron expression</label>
          <div class={styles.row2}>
            <input class={clsx(styles.input, styles.mono)} value={cron} onInput={(e) => setCron((e.target as HTMLInputElement).value)} placeholder="0 3 * * *" />
            <input class={clsx(styles.input, styles.mono)} value={timezone} onInput={(e) => setTimezone((e.target as HTMLInputElement).value)} placeholder="UTC" style={{ maxWidth: '120px' }} />
          </div>
          <div class={styles.presets}>
            {CRON_PRESETS.map(p => (
              <button key={p.cron} class={styles.presetBtn} onClick={() => setCron(p.cron)}>{p.label}</button>
            ))}
          </div>
        </div>
        <div class={styles.field}>
          <label>Misfire policy</label>
          <select class={styles.select} value={misfire} onChange={(e) => setMisfire((e.target as HTMLSelectElement).value as MisfirePolicy)}>
            {MISFIRE_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
        </div>
        <div class={styles.field}>
          <label>kdag job request (JSON)</label>
          <textarea
            class={clsx(styles.input, styles.mono)}
            rows={6}
            value={jobRequest}
            onInput={(e) => setJobRequest((e.target as HTMLTextAreaElement).value)}
            spellcheck={false}
          />
          <div class={styles.hint}>Must resolve to a job definition (job_type=session_summary with a mode, or definition_key).</div>
        </div>

        {error && <div class={clsx(styles.hint, styles.hintErr)}>{error}</div>}

        <div class={styles.dactions}>
          <button class={clsx(styles.btn, styles.btnSm, styles.btnPrimary)} disabled={saving} onClick={handleSave}>
            {saving ? 'Saving…' : props.mode === 'create' ? 'Create schedule' : 'Save changes'}
          </button>
          <button class={clsx(styles.btn, styles.btnSm)} disabled={saving} onClick={props.onCancel}>Cancel</button>
        </div>
      </div>
    </>
  )
}
