import { useState, useEffect, useCallback, useMemo } from 'preact/hooks'
import { Plus, Trash2, HardDrive, Clock, Zap, Bell } from 'lucide-preact'
import clsx from 'clsx'
import { useSettings } from './useSettings'
import {
  desktopPermission,
  requestDesktopPermission,
  desktopNotificationsSupported,
} from '../../lib/desktopNotifications'
import sharedStyles from './SettingsShared.module.css'
import styles from './NotificationsSection.module.css'

const BYTES_PER_GB = 1024 * 1024 * 1024

type Severity = 'info' | 'warning' | 'error'

const SEVERITY_VAR: Record<Severity, string> = {
  info: 'var(--info, var(--brand-blue))',
  warning: 'var(--warning)',
  error: 'var(--error)',
}

interface TierDraft {
  percent: string
  severity: Severity
}

function bytesToGB(bytes: number): string {
  return (bytes / BYTES_PER_GB).toFixed(1)
}

function gbToBytes(gb: number): number {
  return Math.round(gb * BYTES_PER_GB)
}

function tiersToDraft(tiers: Array<{ threshold: number; severity: Severity }>): TierDraft[] {
  return tiers.map((t) => ({ percent: String(Math.round(t.threshold * 100)), severity: t.severity }))
}

function draftToTiers(drafts: TierDraft[]): Array<{ threshold: number; severity: Severity }> {
  const out: Array<{ threshold: number; severity: Severity }> = []
  for (const d of drafts) {
    const pct = parseFloat(d.percent)
    if (!Number.isFinite(pct) || pct <= 0 || pct >= 100) continue
    out.push({ threshold: pct / 100, severity: d.severity })
  }
  return out.sort((a, b) => a.threshold - b.threshold)
}

function tiersEqual(
  a: Array<{ threshold: number; severity: Severity }>,
  b: Array<{ threshold: number; severity: Severity }>
): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i].threshold !== b[i].threshold || a[i].severity !== b[i].severity) return false
  }
  return true
}

interface ToggleProps {
  checked: boolean
  onChange: (next: boolean) => void
  label: string
}

function Toggle({ checked, onChange, label }: ToggleProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      class={clsx(styles.switch, checked && styles.switchOn)}
      onClick={() => onChange(!checked)}
    />
  )
}

export function NotificationsSection() {
  const { settings, loading, saving, error, success, save, clearMessages } = useSettings()

  const [watchEnabled, setWatchEnabled] = useState(true)
  const [itermWarnGb, setItermWarnGb] = useState('20')
  const [chromeRendererWarnGb, setChromeRendererWarnGb] = useState('2')
  const [sessionContextEnabled, setSessionContextEnabled] = useState(true)
  const [tierDrafts, setTierDrafts] = useState<TierDraft[]>([])
  const [bellEnabled, setBellEnabled] = useState(true)
  const [liveMessageEnabled, setLiveMessageEnabled] = useState(true)
  // Server-side native OS banner on the advisory (saved setting, independent of
  // the browser-permission mirror below).
  const [osBannerEnabled, setOsBannerEnabled] = useState(true)
  // Desktop notifications are gated SOLELY on the browser's Notification
  // permission — no khef-side toggle persists. This is live browser state, not
  // a saved setting ('granted' | 'denied' | 'default' | 'unsupported').
  const [permission, setPermission] = useState<NotificationPermission | 'unsupported'>(desktopPermission())

  useEffect(() => {
    if (settings) {
      setWatchEnabled(settings.memory.watchEnabled)
      setItermWarnGb(bytesToGB(settings.memory.itermWarnBytes))
      setChromeRendererWarnGb(bytesToGB(settings.memory.chromeRendererWarnBytes))
      setSessionContextEnabled(settings.sessionContext.watchEnabled)
      setTierDrafts(tiersToDraft(settings.sessionContext.tiers))
      setBellEnabled(settings.notifications.triggered.bell)
      setLiveMessageEnabled(settings.notifications.kdag.liveMessage)
      setOsBannerEnabled(settings.notifications.desktop.osBanner)
    }
  }, [settings])

  const desktopSupported = desktopNotificationsSupported()

  // The "Enable" button is the permission gesture. Requesting permission must
  // happen from a user click. denied/unsupported can't be recovered here (the
  // browser won't re-prompt) — the user changes it in browser site settings.
  const handleEnableDesktop = useCallback(async () => {
    if (!desktopNotificationsSupported()) {
      setPermission('unsupported')
      return
    }
    const result = await requestDesktopPermission()
    setPermission(result)
  }, [])

  const handleSave = useCallback(async () => {
    const gb = parseFloat(itermWarnGb)
    const chromeGb = parseFloat(chromeRendererWarnGb)
    if (!Number.isFinite(gb) || gb <= 0 || !Number.isFinite(chromeGb) || chromeGb <= 0) return
    const nextTiers = draftToTiers(tierDrafts)
    await save({
      memory: {
        watchEnabled,
        itermWarnBytes: gbToBytes(gb),
        chromeRendererWarnBytes: gbToBytes(chromeGb),
      },
      sessionContext: {
        watchEnabled: sessionContextEnabled,
        tiers: nextTiers,
      },
      notifications: {
        triggered: { bell: bellEnabled },
        kdag: { liveMessage: liveMessageEnabled },
        desktop: { osBanner: osBannerEnabled },
      },
    })
  }, [watchEnabled, itermWarnGb, chromeRendererWarnGb, sessionContextEnabled, tierDrafts, bellEnabled, liveMessageEnabled, osBannerEnabled, save])

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 's') {
        e.preventDefault()
        handleSave()
      } else if (e.key === 'Escape') {
        e.preventDefault()
        if (settings) {
          setWatchEnabled(settings.memory.watchEnabled)
          setItermWarnGb(bytesToGB(settings.memory.itermWarnBytes))
          setChromeRendererWarnGb(bytesToGB(settings.memory.chromeRendererWarnBytes))
          setSessionContextEnabled(settings.sessionContext.watchEnabled)
          setTierDrafts(tiersToDraft(settings.sessionContext.tiers))
          setBellEnabled(settings.notifications.triggered.bell)
          setLiveMessageEnabled(settings.notifications.kdag.liveMessage)
          setOsBannerEnabled(settings.notifications.desktop.osBanner)
        }
        clearMessages()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [handleSave, settings, clearMessages])

  const tiersDirty = settings
    ? !tiersEqual(draftToTiers(tierDrafts), settings.sessionContext.tiers)
    : false

  const hasChanges = settings
    ? watchEnabled !== settings.memory.watchEnabled ||
      gbToBytes(parseFloat(itermWarnGb) || 0) !== settings.memory.itermWarnBytes ||
      gbToBytes(parseFloat(chromeRendererWarnGb) || 0) !== settings.memory.chromeRendererWarnBytes ||
      sessionContextEnabled !== settings.sessionContext.watchEnabled ||
      tiersDirty ||
      bellEnabled !== settings.notifications.triggered.bell ||
      liveMessageEnabled !== settings.notifications.kdag.liveMessage ||
      osBannerEnabled !== settings.notifications.desktop.osBanner
    : false

  const updateTier = (idx: number, patch: Partial<TierDraft>) => {
    setTierDrafts((prev) => prev.map((t, i) => (i === idx ? { ...t, ...patch } : t)))
  }

  const addTier = () => {
    setTierDrafts((prev) => [...prev, { percent: '75', severity: 'warning' }])
  }

  const removeTier = (idx: number) => {
    setTierDrafts((prev) => prev.filter((_, i) => i !== idx))
  }

  // Build a sorted copy of the tier drafts for the escalation preview bar.
  const previewTiers = useMemo(() => {
    const valid = tierDrafts
      .map((t) => ({ pct: parseFloat(t.percent), severity: t.severity }))
      .filter((t) => Number.isFinite(t.pct) && t.pct > 0 && t.pct < 100)
      .sort((a, b) => a.pct - b.pct)
    return valid
  }, [tierDrafts])

  if (loading) return <div class={sharedStyles.description}>Loading...</div>

  return (
    <div class={styles.page}>
      <div class={styles.header}>
        <p class={styles.pageSubtitle}>
          Banner alerts triggered by background watchers. Each watcher can be toggled and tuned independently.
        </p>
      </div>

      {/* Memory watcher */}
      <section class={styles.card}>
        <header class={styles.cardHeader}>
          <div class={styles.cardHeaderLeft}>
            <span class={styles.cardIcon}><HardDrive size={16} /></span>
            <div>
              <h2 class={styles.cardTitle}>Memory watcher</h2>
              <div class={styles.cardSubtitle}>Alerts when tracked apps exceed a resident-memory threshold</div>
            </div>
          </div>
          <Toggle checked={watchEnabled} onChange={setWatchEnabled} label="Enable memory watcher" />
        </header>
        <div class={clsx(styles.cardBody, !watchEnabled && styles.cardBodyDimmed)}>
          <div class={styles.field}>
            <label class={styles.fieldLabel} htmlFor="itermWarnGb">iTerm warning threshold</label>
            <div class={styles.inlineField}>
              <input
                id="itermWarnGb"
                class={styles.input}
                type="number"
                min="0.5"
                step="0.5"
                value={itermWarnGb}
                onInput={(e) => setItermWarnGb((e.target as HTMLInputElement).value)}
                disabled={!watchEnabled}
              />
              <span class={styles.unit}>GB</span>
            </div>
            <p class={styles.fieldHelp}>
              A banner appears when iTerm's total resident memory (across all tabs) crosses this value. Long Claude
              Code sessions can accumulate scrollback into many GB — default is 20 GB.
            </p>
          </div>
          <div class={styles.field}>
            <label class={styles.fieldLabel} htmlFor="chromeRendererWarnGb">Chrome renderer warning threshold</label>
            <div class={styles.inlineField}>
              <input
                id="chromeRendererWarnGb"
                class={styles.input}
                type="number"
                min="0.5"
                step="0.5"
                value={chromeRendererWarnGb}
                onInput={(e) => setChromeRendererWarnGb((e.target as HTMLInputElement).value)}
                disabled={!watchEnabled}
              />
              <span class={styles.unit}>GB</span>
            </div>
            <p class={styles.fieldHelp}>
              A banner appears when any Chrome renderer process crosses this value (default 2 GB). The alert includes
              its PID so you can find the tab or frame in Chrome Task Manager. Chrome can share a renderer across tabs.
            </p>
          </div>
        </div>
      </section>

      {/* Session context */}
      <section class={styles.card}>
        <header class={styles.cardHeader}>
          <div class={styles.cardHeaderLeft}>
            <span class={styles.cardIcon}><Clock size={16} /></span>
            <div>
              <h2 class={styles.cardTitle}>Session context</h2>
              <div class={styles.cardSubtitle}>Alerts at percentage tiers of a session's context window</div>
            </div>
          </div>
          <Toggle
            checked={sessionContextEnabled}
            onChange={setSessionContextEnabled}
            label="Enable session context notifications"
          />
        </header>
        <div class={clsx(styles.cardBody, !sessionContextEnabled && styles.cardBodyDimmed)}>
          {previewTiers.length > 0 && (
            <div class={styles.escPreviewWrap}>
              <div class={styles.escPreviewLabel}>Escalation preview</div>
              <div class={styles.escalation}>
                {previewTiers.map((t) => (
                  <span key={`${t.pct}-${t.severity}`}>
                    <span
                      class={styles.escMark}
                      style={{ left: `${t.pct}%`, background: SEVERITY_VAR[t.severity] }}
                    />
                    <span
                      class={styles.escLabel}
                      style={{ left: `${t.pct}%`, color: SEVERITY_VAR[t.severity] }}
                    >
                      {t.pct}% · {t.severity}
                    </span>
                  </span>
                ))}
              </div>
            </div>
          )}

          <div class={styles.field}>
            <label class={styles.fieldLabel}>Context tiers</label>
            <div class={styles.tierStack}>
              {tierDrafts.length === 0 && (
                <div class={styles.emptyTiers}>No tiers configured — notifications will never fire.</div>
              )}
              {tierDrafts.map((t, idx) => {
                const severityVar = SEVERITY_VAR[t.severity]
                const rowStyle = { '--severity': severityVar } as Record<string, string>
                return (
                  <div key={idx} class={styles.tierRow} style={rowStyle}>
                    <span class={styles.tierDot} />
                    <input
                      class={styles.tierPct}
                      type="number"
                      min="1"
                      max="99"
                      step="1"
                      value={t.percent}
                      onInput={(e) => updateTier(idx, { percent: (e.target as HTMLInputElement).value })}
                      disabled={!sessionContextEnabled}
                      aria-label="Threshold percent"
                    />
                    <span class={styles.tierPctSign}>%</span>
                    <select
                      class={styles.tierSev}
                      value={t.severity}
                      onChange={(e) => updateTier(idx, { severity: (e.target as HTMLSelectElement).value as Severity })}
                      disabled={!sessionContextEnabled}
                      aria-label="Severity"
                    >
                      <option value="info">info</option>
                      <option value="warning">warning</option>
                      <option value="error">error</option>
                    </select>
                    <span class={styles.tierSpacer} />
                    <button
                      type="button"
                      class={styles.tierDelete}
                      onClick={() => removeTier(idx)}
                      disabled={!sessionContextEnabled}
                      title="Remove tier"
                      aria-label="Remove tier"
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                )
              })}
              <button
                type="button"
                class={styles.addTier}
                onClick={addTier}
                disabled={!sessionContextEnabled}
              >
                <Plus size={14} /> Add tier
              </button>
            </div>
            <p class={styles.fieldHelp}>
              Each tier fires when the session's used context crosses the threshold. Dismissing a tier keeps the banner
              hidden until the session reaches a higher tier.
            </p>
          </div>
        </div>
      </section>

      {/* Triggered jobs */}
      <section class={styles.card}>
        <header class={styles.cardHeader}>
          <div class={styles.cardHeaderLeft}>
            <span class={styles.cardIcon}><Zap size={16} /></span>
            <div>
              <h2 class={styles.cardTitle}>Triggered jobs</h2>
              <div class={styles.cardSubtitle}>
                Notifications when a kdag job finishes. Bell and live-message channels.
              </div>
            </div>
          </div>
        </header>
        <div class={styles.cardBody}>
          <div class={styles.fieldRow}>
            <div class={styles.fieldRowLeft}>
              <div class={styles.fieldLabel}>Bell + toast</div>
              <p class={styles.fieldHelp}>
                In-app bell badge and toast for trigger-launched job completions only. Manual / mcp / schedule
                jobs are silent for this channel regardless. Per-trigger silencing lives on each trigger's
                detail panel.
              </p>
            </div>
            <Toggle
              checked={bellEnabled}
              onChange={setBellEnabled}
              label="Enable bell + toast for triggered jobs"
            />
          </div>
          <div class={styles.fieldRow}>
            <div class={styles.fieldRowLeft}>
              <div class={styles.fieldLabel}>Live message</div>
              <p class={styles.fieldHelp}>
                When set, a live message is delivered to a job's target session on completion. Applies to ANY
                job with a notify_session_id set (trigger / schedule / manual / mcp). Per-trigger silencing
                still applies for trigger-launched jobs.
              </p>
            </div>
            <Toggle
              checked={liveMessageEnabled}
              onChange={setLiveMessageEnabled}
              label="Enable live-message delivery on job completion"
            />
          </div>
        </div>
      </section>

      {/* Desktop notifications — gated solely on browser permission */}
      <section class={styles.card}>
        <header class={styles.cardHeader}>
          <div class={styles.cardHeaderLeft}>
            <span class={styles.cardIcon}><Bell size={16} /></span>
            <div>
              <h2 class={styles.cardTitle}>Desktop notifications</h2>
            </div>
          </div>
        </header>
        <div class={styles.cardBody}>
          <div class={styles.fieldRow}>
            <div class={styles.fieldRowLeft}>
              <div class={styles.fieldLabel}>Native banner</div>
              <p class={styles.fieldHelp}>
                Posts server-side macOS banners for the “summarize before /compact” advisory and for kdag jobs
                that opt in with notify_os_banner. Works even when no khef tab is open.
              </p>
            </div>
            <Toggle
              checked={osBannerEnabled}
              onChange={setOsBannerEnabled}
              label="Enable server-side native banners"
            />
          </div>
          {/* Browser permission is a separate, gesture-gated capability — surface
              the Enable button only while it can still be granted. */}
          {desktopSupported && permission === 'default' && (
            <button type="button" class={styles.saveButton} onClick={() => void handleEnableDesktop()}>
              Also allow browser notifications
            </button>
          )}
        </div>
      </section>

      {error && <div class={styles.error}>{error}</div>}
      {success && <div class={styles.success}>Settings saved successfully</div>}

      {hasChanges && (
        <div class={styles.actions}>
          <span class={styles.shortcutHint}>⌘S</span>
          <button class={styles.saveButton} onClick={handleSave} disabled={saving}>
            {saving ? 'Saving...' : 'Save settings'}
          </button>
        </div>
      )}
    </div>
  )
}
