import { useCallback, useEffect, useState } from 'preact/hooks'
import { useSettings } from './useSettings'
import shared from './SettingsShared.module.css'

export function UsageSection() {
  const { settings, loading, saving, error, success, save, clearMessages } = useSettings()
  const [claudeLimit, setClaudeLimit] = useState('250')
  const [claudeWarn, setClaudeWarn] = useState('85')
  const [claudeBell, setClaudeBell] = useState(true)
  const [codexLimit, setCodexLimit] = useState('0')
  const [codexDailyWarn, setCodexDailyWarn] = useState('85')
  const [codexQuotaWarn, setCodexQuotaWarn] = useState('85')
  const [codexBell, setCodexBell] = useState(true)
  const [timezone, setTimezone] = useState('')

  const reset = useCallback(() => {
    if (!settings) return
    setClaudeLimit(String(settings.usage.dailyLimitUsd))
    setClaudeWarn(String(settings.usage.warnPercent))
    setClaudeBell(settings.usage.bellEnabled)
    setCodexLimit(String(settings.usage.codex.dailyLimitUsd))
    setCodexDailyWarn(String(settings.usage.codex.dailyWarnPercent))
    setCodexQuotaWarn(String(settings.usage.codex.quotaWarnPercent))
    setCodexBell(settings.usage.codex.bellEnabled)
    setTimezone(settings.usage.timezone)
  }, [settings])

  useEffect(() => reset(), [reset])

  const handleSave = useCallback(async () => {
    const claudeDailyLimit = Number(claudeLimit)
    const claudeWarning = Number(claudeWarn)
    const codexDailyLimit = Number(codexLimit)
    const codexDailyWarning = Number(codexDailyWarn)
    const codexQuotaWarning = Number(codexQuotaWarn)
    const validPercent = (value: number) => Number.isFinite(value) && value > 0 && value <= 100
    if (
      !Number.isFinite(claudeDailyLimit) || claudeDailyLimit <= 0
      || !Number.isFinite(codexDailyLimit) || codexDailyLimit < 0
      || !validPercent(claudeWarning)
      || !validPercent(codexDailyWarning)
      || !validPercent(codexQuotaWarning)
    ) return
    await save({
      usage: {
        dailyLimitUsd: claudeDailyLimit,
        warnPercent: claudeWarning,
        timezone: timezone.trim(),
        bellEnabled: claudeBell,
        codex: {
          dailyLimitUsd: codexDailyLimit,
          dailyWarnPercent: codexDailyWarning,
          quotaWarnPercent: codexQuotaWarning,
          bellEnabled: codexBell,
        },
      },
    })
  }, [claudeLimit, claudeWarn, claudeBell, codexLimit, codexDailyWarn, codexQuotaWarn, codexBell, timezone, save])

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key === 's') {
        event.preventDefault()
        void handleSave()
      } else if (event.key === 'Escape') {
        event.preventDefault()
        reset()
        clearMessages()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [handleSave, reset, clearMessages])

  if (loading || !settings) return <p class={shared.description}>Loading usage settings...</p>

  const hasChanges =
    Number(claudeLimit) !== settings.usage.dailyLimitUsd
    || Number(claudeWarn) !== settings.usage.warnPercent
    || claudeBell !== settings.usage.bellEnabled
    || Number(codexLimit) !== settings.usage.codex.dailyLimitUsd
    || Number(codexDailyWarn) !== settings.usage.codex.dailyWarnPercent
    || Number(codexQuotaWarn) !== settings.usage.codex.quotaWarnPercent
    || codexBell !== settings.usage.codex.bellEnabled
    || timezone !== settings.usage.timezone

  return (
    <section class={shared.section}>
      <h2 class={shared.sectionTitle}>Usage gauges</h2>
      <p class={shared.description}>
        Configure the gauges and threshold notifications shown on Stats → Daily Usage. Dollar limits are your
        own API-equivalent pacing targets across all projects; they are not provider-enforced caps.
      </p>

      <h3>Claude</h3>
      <div class={shared.field}>
        <label class={shared.label} htmlFor="usageDailyLimit">Daily limit, all projects (USD)</label>
        <input id="usageDailyLimit" class={shared.input} type="number" min="0.01" step="1" value={claudeLimit}
          onInput={(event) => setClaudeLimit((event.target as HTMLInputElement).value)} />
      </div>
      <div class={shared.field}>
        <label class={shared.label} htmlFor="usageWarnPercent">Daily warning threshold (%)</label>
        <input id="usageWarnPercent" class={shared.input} type="number" min="1" max="100" step="1" value={claudeWarn}
          onInput={(event) => setClaudeWarn((event.target as HTMLInputElement).value)} />
      </div>
      <button type="button" class={shared.toggleRow} role="switch" aria-checked={claudeBell}
        onClick={() => setClaudeBell((enabled) => !enabled)}>
        <span class={`${shared.toggle} ${claudeBell ? shared.toggleOn : ''}`}><span class={shared.toggleSlider} /></span>
        <span class={shared.toggleLabel}>Claude daily-spend bell and toast</span>
      </button>

      <h3>Codex</h3>
      <p class={shared.description}>
        Codex’s provider quota is the authoritative subscription-window gauge. The optional dollar limit only
        paces today’s API-equivalent token cost; set it to 0 to disable that percentage and its alerts.
      </p>
      <div class={shared.field}>
        <label class={shared.label} htmlFor="usageCodexDailyLimit">Optional daily limit, all projects (USD)</label>
        <input id="usageCodexDailyLimit" class={shared.input} type="number" min="0" step="1" value={codexLimit}
          onInput={(event) => setCodexLimit((event.target as HTMLInputElement).value)} />
      </div>
      <div class={shared.field}>
        <label class={shared.label} htmlFor="usageCodexDailyWarn">Daily spend warning threshold (%)</label>
        <input id="usageCodexDailyWarn" class={shared.input} type="number" min="1" max="100" step="1" value={codexDailyWarn}
          onInput={(event) => setCodexDailyWarn((event.target as HTMLInputElement).value)} />
      </div>
      <div class={shared.field}>
        <label class={shared.label} htmlFor="usageCodexQuotaWarn">Provider quota warning threshold (%)</label>
        <input id="usageCodexQuotaWarn" class={shared.input} type="number" min="1" max="100" step="1" value={codexQuotaWarn}
          onInput={(event) => setCodexQuotaWarn((event.target as HTMLInputElement).value)} />
      </div>
      <button type="button" class={shared.toggleRow} role="switch" aria-checked={codexBell}
        onClick={() => setCodexBell((enabled) => !enabled)}>
        <span class={`${shared.toggle} ${codexBell ? shared.toggleOn : ''}`}><span class={shared.toggleSlider} /></span>
        <span class={shared.toggleLabel}>Codex quota and optional daily-spend bell and toast</span>
      </button>

      <h3>Shared day boundary</h3>
      <div class={shared.field}>
        <label class={shared.label} htmlFor="usageTimezone">Timezone</label>
        <input id="usageTimezone" class={shared.inputWide} type="text"
          placeholder={Intl.DateTimeFormat().resolvedOptions().timeZone} value={timezone}
          onInput={(event) => setTimezone((event.target as HTMLInputElement).value)} />
        <p class={shared.description}>
          Use an IANA name such as America/Chicago. Blank uses the API host timezone. Changing this requires a
          force session sync to rebucket existing history.
        </p>
      </div>

      {error && <p class={shared.error}>{error}</p>}
      {success && <p class={shared.success}>Usage settings saved.</p>}
      <div class={shared.actions}>
        <button type="button" class={shared.saveButton} disabled={!hasChanges || saving} onClick={() => void handleSave()}>
          {saving ? 'Saving...' : 'Save'}
        </button>
        <span class={shared.shortcutHint}>⌘S to save · Esc to reset</span>
      </div>
    </section>
  )
}
