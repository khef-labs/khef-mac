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
          <p class={styles.subtitle}>Scheduled launchers that fire kdag jobs in the background</p>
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
  const recentFires = s.recent_fires?.slice(0, 5) ?? []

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
        <div class={styles.field}><label>Cron or interval expression</label><div class={styles.val}>{s.cron_expression}  ({s.timezone})</div></div>
        <div class={styles.field}><label>Next run</label><div class={styles.val}>{new Date(s.next_run_at).toLocaleString()} · {formatRelativeTime(s.next_run_at)}</div></div>
        <div class={styles.field}><label>Misfire policy</label><div class={styles.val}>{s.misfire_policy}{s.misfire_policy === 'catch_up' ? ` (max ${s.catch_up_max})` : ''}</div></div>
        <div class={styles.field}>
          <label>kdag job request (authored by agent · read-only)</label>
          <div class={styles.collapse} onClick={() => setShowJson(v => !v)}>
            {showJson ? '▾ hide' : '▸ show'} request JSON
          </div>
          {showJson && <pre class={styles.jsonBlock}>{JSON.stringify(s.kdag_job_request, null, 2)}</pre>}
        </div>

        <div class={styles.dactions} data-testid="schedule-actions">
          <button class={clsx(styles.btn, styles.btnSm)} onClick={() => setEditing(true)}>Edit</button>
          <button class={clsx(styles.btn, styles.btnSm)} disabled={busy} onClick={props.onRunNow}>
            <Play size={12} /> Run now
          </button>
          <button class={clsx(styles.btn, styles.btnSm, styles.btnDanger)} style={{ marginLeft: 'auto' }} onClick={props.onDelete}>
            <Trash2 size={12} /> Delete
          </button>
        </div>

        <div class={styles.field} data-testid="schedule-recent-fires">
          <label>Recent fires</label>
          {recentFires.length > 0 ? (
            <div class={styles.fires}>
              {recentFires.map((f: ScheduleFire) => (
                <div key={f.id} class={styles.fire} data-testid="schedule-fire">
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
      </div>
    </>
  )
}

/* ── Create / edit form ── */

type PingQuietHours = { enabled: boolean; start: string; timezone: string }
type PingTargetConfig = { include: string[]; exclude: string[]; quiet_hours: PingQuietHours }

const DEFAULT_PING_QUIET_HOURS: PingQuietHours = {
  enabled: true, start: '20:00', timezone: 'America/Chicago',
}

function pingTargetConfig(request: Record<string, unknown>): PingTargetConfig | null {
  if (request.definition_key !== 'ping-active-sessions') return null
  const inputs = request.inputs as Record<string, unknown> | undefined
  const raw = inputs?.targets
  const config = raw == null || raw === '' ? {} : JSON.parse(String(raw))
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('Ping targets must be a JSON object')
  }
  const include = config.include ?? ['all']
  const exclude = config.exclude ?? []
  if (!Array.isArray(include) || !include.every((s: unknown) => typeof s === 'string') ||
      !Array.isArray(exclude) || !exclude.every((s: unknown) => typeof s === 'string')) {
    throw new Error('Ping targets include and exclude must be string arrays')
  }
  const rawQuiet = config.quiet_hours ?? {}
  if (!rawQuiet || typeof rawQuiet !== 'object' || Array.isArray(rawQuiet)) {
    throw new Error('Ping quiet hours must be an object')
  }
  const quiet_hours = {
    enabled: rawQuiet.enabled ?? DEFAULT_PING_QUIET_HOURS.enabled,
    start: rawQuiet.start ?? DEFAULT_PING_QUIET_HOURS.start,
    timezone: rawQuiet.timezone ?? DEFAULT_PING_QUIET_HOURS.timezone,
  }
  if (typeof quiet_hours.enabled !== 'boolean' || typeof quiet_hours.start !== 'string' ||
      typeof quiet_hours.timezone !== 'string') {
    throw new Error('Daily ping window needs an enabled flag, cutoff time, and timezone')
  }
  return { include, exclude, quiet_hours }
}

function pingNameFields(rawRequest: string): { include: string; exclude: string; quiet_hours: PingQuietHours } | null {
  try {
    const targets = pingTargetConfig(JSON.parse(rawRequest))
    if (!targets) return null
    const names = (selectors: string[]) => selectors
      .filter((selector) => selector.startsWith('name:'))
      .map((selector) => selector.slice(5))
      .join(', ')
    return { include: names(targets.include), exclude: names(targets.exclude), quiet_hours: targets.quiet_hours }
  } catch { return null }
}

function commaSeparatedNames(value: string): string[] {
  return [...new Set(value.split(',').map((name) => name.trim()).filter(Boolean))]
}

function applyPingNameFields(request: Record<string, unknown>, includeNames: string, excludeNames: string): Record<string, unknown> {
  const targets = pingTargetConfig(request)
  if (!targets) return request
  const namedIncludes = commaSeparatedNames(includeNames).map((name) => `name:${name}`)
  const otherIncludes = targets.include.filter((selector) => selector !== 'all' && !selector.startsWith('name:'))
  const include = [...otherIncludes, ...namedIncludes]
  const exclude = [
    ...targets.exclude.filter((selector) => !selector.startsWith('name:')),
    ...commaSeparatedNames(excludeNames).map((name) => `name:${name}`),
  ]
  const inputs = request.inputs as Record<string, unknown> | undefined
  return {
    ...request,
    inputs: {
      ...inputs,
      targets: JSON.stringify({ ...targets, include: include.length ? include : ['all'], exclude }),
    },
  }
}

function applyPingQuietHours(request: Record<string, unknown>, quietHours: PingQuietHours): Record<string, unknown> {
  const targets = pingTargetConfig(request)
  if (!targets) return request
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(quietHours.start)) {
    throw new Error('Daily ping cutoff needs an HH:MM time')
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: quietHours.timezone })
  } catch {
    throw new Error('Daily ping cutoff needs a valid IANA timezone, such as America/Chicago')
  }
  const inputs = request.inputs as Record<string, unknown> | undefined
  return { ...request, inputs: { ...inputs, targets: JSON.stringify({ ...targets, quiet_hours: quietHours }) } }
}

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
  const initialPingNames = pingNameFields(jobRequest)
  const [includeNames, setIncludeNames] = useState(initialPingNames?.include ?? '')
  const [excludeNames, setExcludeNames] = useState(initialPingNames?.exclude ?? '')
  const [quietHours, setQuietHours] = useState<PingQuietHours>(initialPingNames?.quiet_hours ?? DEFAULT_PING_QUIET_HOURS)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const updatePingNames = (include: string, exclude: string) => {
    setIncludeNames(include)
    setExcludeNames(exclude)
    try {
      setJobRequest(JSON.stringify(applyPingNameFields(JSON.parse(jobRequest), include, exclude), null, 2))
    } catch { /* Save will report invalid JSON. */ }
  }

  const updateJobRequest = (value: string) => {
    setJobRequest(value)
    const names = pingNameFields(value)
    if (names) {
      setIncludeNames(names.include)
      setExcludeNames(names.exclude)
      setQuietHours(names.quiet_hours)
    }
  }

  const updatePingQuietHours = (next: PingQuietHours) => {
    setQuietHours(next)
    try {
      const request = JSON.parse(jobRequest)
      const targets = pingTargetConfig(request)
      if (!targets) return
      const inputs = request.inputs as Record<string, unknown> | undefined
      setJobRequest(JSON.stringify({
        ...request,
        inputs: { ...inputs, targets: JSON.stringify({ ...targets, quiet_hours: next }) },
      }, null, 2))
    } catch { /* Save will report invalid JSON. */ }
  }

  const handleSave = async () => {
    setError(null)
    if (!name.trim()) { setError('Name is required'); return }
    if (!cron.trim()) { setError('Cron or interval expression is required'); return }
    let parsed: Record<string, unknown>
    try {
      parsed = applyPingQuietHours(applyPingNameFields(JSON.parse(jobRequest), includeNames, excludeNames), quietHours)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'kdag job request and ping targets must be valid JSON')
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
          <label>Cron or interval expression</label>
          <div class={styles.row2}>
            <input class={clsx(styles.input, styles.mono)} value={cron} onInput={(e) => setCron((e.target as HTMLInputElement).value)} placeholder="@every 55m" />
            <input class={clsx(styles.input, styles.mono)} value={timezone} onInput={(e) => setTimezone((e.target as HTMLInputElement).value)} placeholder="UTC" style={{ maxWidth: '120px' }} />
          </div>
          <div class={styles.presets}>
            {CRON_PRESETS.map(p => (
              <button key={p.cron} class={styles.presetBtn} onClick={() => setCron(p.cron)}>{p.label}</button>
            ))}
          </div>
          <div class={styles.hint}>Use <code>@every 55m</code> for a fixed 55-minute interval across hour boundaries.</div>
        </div>
        <div class={styles.field}>
          <label>Misfire policy</label>
          <select class={styles.select} value={misfire} onChange={(e) => setMisfire((e.target as HTMLSelectElement).value as MisfirePolicy)}>
            {MISFIRE_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
        </div>
        {pingNameFields(jobRequest) && (
          <>
            <div class={styles.field}>
              <label for="ping-include-names">Include names</label>
              <input id="ping-include-names" class={styles.input} value={includeNames} onInput={(e) => updatePingNames((e.target as HTMLInputElement).value, excludeNames)} placeholder="hana, phil" />
              <div class={styles.hint}>Comma-separated session names. Blank includes all active sessions unless the JSON has other include selectors.</div>
            </div>
            <div class={styles.field}>
              <label for="ping-exclude-names">Exclude names</label>
              <input id="ping-exclude-names" class={styles.input} value={excludeNames} onInput={(e) => updatePingNames(includeNames, (e.target as HTMLInputElement).value)} placeholder="old-session, test-session" />
              <div class={styles.hint}>These names are removed from the selected recipients.</div>
            </div>
            <div class={styles.field}>
              <label class={styles.checkboxLabel} for="ping-quiet-enabled">
                <input id="ping-quiet-enabled" type="checkbox" checked={quietHours.enabled} onChange={(e) => updatePingQuietHours({ ...quietHours, enabled: (e.target as HTMLInputElement).checked })} />
                Daily ping window
              </label>
              <div class={styles.row2}>
                <div>
                  <label for="ping-quiet-start">Stop at</label>
                  <input id="ping-quiet-start" type="time" class={styles.input} value={quietHours.start} disabled={!quietHours.enabled} onInput={(e) => updatePingQuietHours({ ...quietHours, start: (e.target as HTMLInputElement).value })} />
                </div>
              </div>
              <label for="ping-quiet-timezone">Timezone</label>
              <input id="ping-quiet-timezone" class={styles.input} value={quietHours.timezone} disabled={!quietHours.enabled} onInput={(e) => updatePingQuietHours({ ...quietHours, timezone: (e.target as HTMLInputElement).value })} placeholder="America/Chicago" />
              <div class={styles.hint}>{quietHours.enabled
                ? 'Each session starts receiving pings after its first real message of the day. The default schedule checks every minute and pings only after 55 minutes without conversation activity. Busy sessions and drafts are skipped, with no ping queued for later. Pings stop at this time. Default: 8 PM Central. A Kdag ping does not activate a session.'
                : 'Daily gating is off; the evening cutoff and first-message requirement are bypassed. Pings still require 55 minutes of inactivity and an idle session with no draft.'}</div>
            </div>
          </>
        )}

        <div class={styles.field}>
          <label>kdag job request (JSON)</label>
          <textarea
            class={clsx(styles.input, styles.mono)}
            rows={6}
            value={jobRequest}
            onInput={(e) => updateJobRequest((e.target as HTMLTextAreaElement).value)}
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
