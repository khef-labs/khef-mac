import { Link } from 'wouter-preact'
import type { StatsUsageTodayResponse } from '../../types/api'
import styles from './TodayUsageCard.module.css'

interface TodayUsageCardProps {
  usage: StatsUsageTodayResponse
}

function money(value: number): string {
  return `$${value.toFixed(2)}`
}

function formatCountdown(seconds: number): string {
  const totalMinutes = Math.max(0, Math.ceil(seconds / 60))
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  return `${hours}h ${minutes}m`
}

function formatWindow(minutes: number): string {
  if (minutes % 10080 === 0) return `${minutes / 10080} week${minutes === 10080 ? '' : 's'}`
  if (minutes % 1440 === 0) return `${minutes / 1440} day${minutes === 1440 ? '' : 's'}`
  if (minutes % 60 === 0) return `${minutes / 60} hour${minutes === 60 ? '' : 's'}`
  return `${minutes} minutes`
}

function modelLabel(model: string): string {
  return model
    .replace(/^claude-/, '')
    .replace(/-\d{8}$/, '')
    .split('-')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

function gaugeTone(percent: number, warning: number): string {
  return percent >= warning
    ? styles.gaugeDanger
    : percent >= 70
      ? styles.gaugeWarning
      : styles.gaugeSafe
}

export function TodayUsageCard({ usage }: TodayUsageCardProps) {
  const maxHour = Math.max(...usage.by_hour.map((entry) => entry.spend_usd), 0.01)
  const quota = usage.provider_quota?.primary ?? null
  const unpriced = new Set(usage.unpriced_models.map((model) => model.model))
  const input = usage.by_model.reduce((total, model) => total + model.input_tokens, 0)
  const cacheRead = usage.by_model.reduce((total, model) => total + model.cache_read_tokens, 0)
  const cacheCreated = usage.by_model.reduce((total, model) => total + model.cache_creation_tokens, 0)
  const cacheHitRate = input + cacheRead + cacheCreated > 0
    ? `${Math.round((cacheRead / (input + cacheRead + cacheCreated)) * 100)}%`
    : '—'

  return (
    <section class={styles.card} data-testid="stats-page--today-card">
      {usage.assistant === 'codex-cli' && (
        <div class={styles.quotaPanel} data-testid="stats-page--codex-provider-quota">
          {quota ? (
            <>
              <div class={styles.header}>
                <div>
                  <div class={styles.eyebrow}>Provider quota · {formatWindow(quota.window_minutes)}</div>
                  <h2 class={styles.title}>Codex subscription window</h2>
                </div>
                <div class={styles.total}><strong>{quota.used_percent.toFixed(1)}%</strong></div>
              </div>
              <div class={styles.gaugeTrack} role="progressbar" aria-label="Codex provider quota"
                aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(quota.used_percent, 100)}>
                <div class={`${styles.gaugeFill} ${gaugeTone(quota.used_percent, usage.quota_warn_percent)}`}
                  style={{ width: `${Math.min(quota.used_percent, 100)}%` }} />
              </div>
              <div class={styles.gaugeMeta}>
                <span>{usage.provider_quota?.plan_type ? `${usage.provider_quota.plan_type} plan` : 'Codex plan'} · warning at {usage.quota_warn_percent}%</span>
                <span>Resets {new Date(quota.resets_at).toLocaleString()}</span>
              </div>
            </>
          ) : (
            <div>
              <div class={styles.eyebrow}>Provider quota</div>
              <h2 class={styles.title}>No active Codex window</h2>
              <p class={styles.empty}>
                Codex reports its quota inside session transcripts, so a window only appears while a recent
                session is synced. Windows that have already reset are not shown.
              </p>
            </div>
          )}
        </div>
      )}

      <div class={styles.header}>
        <div>
          <div class={styles.eyebrow}>Today · {usage.timezone}</div>
          <h2 class={styles.title}>Daily {usage.assistant_label} API-equivalent spend</h2>
        </div>
        <div class={styles.total} data-testid="stats-page--today-spend">
          <strong>{money(usage.spend_usd)}</strong>
          <Link href="/settings/usage" class={styles.limitLink} title="Change usage limits in Settings"
            data-testid="stats-page--today-limit-link">
            {usage.limit_usd > 0 ? ` / ${money(usage.limit_usd)}` : ' · set limit'}
          </Link>
        </div>
      </div>

      {usage.limit_usd > 0 ? (
        <>
          <div class={styles.gaugeTrack} data-testid="stats-page--today-gauge" role="progressbar"
            aria-label={`Daily ${usage.assistant_label} spend`} aria-valuemin={0} aria-valuemax={100}
            aria-valuenow={Math.min(usage.percent, 100)}>
            <div class={`${styles.gaugeFill} ${gaugeTone(usage.percent, usage.warn_percent)}`}
              style={{ width: `${Math.min(usage.percent, 100)}%` }} />
          </div>
          <div class={styles.gaugeMeta}>
            <span>{usage.percent.toFixed(1)}% used</span>
            <span>Warning at {usage.warn_percent}%</span>
          </div>
        </>
      ) : (
        <p class={styles.disabledLimit}>Daily dollar pacing is disabled. Raw spend and provider quota remain available.</p>
      )}

      <div class={styles.stats}>
        <div class={styles.stat}><span>Spend</span><strong>{money(usage.spend_usd)}</strong></div>
        <div class={styles.stat} title="Cache reads divided by all input tokens, including cache writes">
          <span>Cache hit rate</span><strong data-testid="stats-page--today-cache-hit-rate">{cacheHitRate}</strong>
        </div>
        <div class={styles.stat}><span>Burn rate</span><strong>{money(usage.burn_rate_usd_per_hour)}/hr</strong></div>
        <div class={styles.stat}><span>Projected</span><strong>{money(usage.projected_usd)}</strong></div>
        <div class={styles.stat}><span>Local day resets in</span><strong>{formatCountdown(usage.seconds_until_reset)}</strong></div>
      </div>

      <div class={styles.detailGrid}>
        <div class={styles.detailSection}>
          <h3>By model</h3>
          {usage.by_model.length > 0 ? usage.by_model.map((model) => (
            <div class={styles.modelRow} key={model.model}>
              <span>{modelLabel(model.model)}{unpriced.has(model.model) ? ' · unpriced' : ''}</span>
              <strong>{unpriced.has(model.model) ? '—' : money(model.spend_usd)}</strong>
            </div>
          )) : <p class={styles.empty}>No usage recorded yet.</p>}
        </div>

        <div class={styles.detailSection}>
          <h3>Hourly spend</h3>
          <div class={styles.hourChart} aria-label="Hourly spend chart">
            {usage.by_hour.map((entry) => (
              <div class={styles.hourColumn} key={entry.hour}
                title={`${String(entry.hour).padStart(2, '0')}:00 · ${money(entry.spend_usd)}`}>
                <div class={styles.hourBar}
                  style={{ height: entry.spend_usd > 0 ? `${Math.max(3, (entry.spend_usd / maxHour) * 100)}%` : '0%' }} />
                {entry.hour % 6 === 0 && <span>{entry.hour}</span>}
              </div>
            ))}
          </div>
        </div>
      </div>

      {usage.top_sessions.length > 0 && (
        <div class={styles.detailSection}>
          <h3>Top sessions today</h3>
          {usage.top_sessions.map((session) => (
            <div class={styles.modelRow} key={`${session.nickname}:${session.project ?? ''}`}>
              <span>{session.nickname}{session.project ? ` · ${session.project}` : ''}</span>
              <div class={styles.sessionMetrics}>
                <span class={styles.sessionCacheRate} title="Today's cache reads divided by all input tokens, including cache writes">
                  Cache {session.cache_hit_rate == null ? '—' : `${Math.round(session.cache_hit_rate * 100)}%`}
                </span>
                <strong title={session.estimated_cost_complete ? undefined : 'API-equivalent cost unavailable for this session’s model'}>
                  {session.estimated_cost_complete ? money(session.spend_usd) : '—'}
                </strong>
              </div>
            </div>
          ))}
        </div>
      )}

      {!usage.estimated_cost_complete && (
        <p class={styles.pricingWarning}>
          API-equivalent totals are incomplete because these models have no configured price: {' '}
          {usage.unpriced_models.map((model) => model.model).join(', ')}.
        </p>
      )}

      <p class={styles.footnote}>
        {usage.assistant_label} session turns{usage.assistant === 'claude-code' ? ' and recorded kdag Claude prompt calls' : ''} in {usage.timezone}. Dollar figures use
        published API token rates and may not match subscription accounting. Top sessions lists sessions only.
        The local-day totals ignore the project and range filters above.
      </p>
    </section>
  )
}
