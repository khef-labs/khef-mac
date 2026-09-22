import { logger } from '../lib/logger';
import {
  clearNotification,
  getNotification,
  listNotifications,
  raiseNotification,
} from './notifications';
import { getTodayUsage, getUsageSettings, type UsageAssistant } from './usage';

const log = logger.child({ component: 'usage-watcher' });
const INTERVAL_MS = 60_000;
let timer: NodeJS.Timeout | null = null;

function formatCountdown(seconds: number): string {
  const totalMinutes = Math.max(0, Math.ceil(seconds / 60));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${hours}h ${minutes}m`;
}

function clearAssistantNotifications(assistant: UsageAssistant): void {
  for (const notification of listNotifications({ includeDismissed: true })) {
    if (notification.meta?.assistant === assistant) clearNotification(notification.id);
  }
}

async function checkAssistantUsage(assistant: UsageAssistant): Promise<void> {
  const settings = await getUsageSettings(assistant);
  if (!settings.bellEnabled) {
    clearAssistantNotifications(assistant);
    return;
  }

  const usage = await getTodayUsage(new Date(), assistant);
  const label = usage.assistant_label;
  const dailyId = `usage.daily.${assistant}.${usage.day}`;

  // Remove stale daily cycles for this assistant only. A second assistant's
  // watcher must never clear the first assistant's visible or dismissed bell.
  for (const notification of listNotifications({ includeDismissed: true })) {
    if (
      notification.kind === 'usage.daily'
      && notification.meta?.assistant === assistant
      && notification.meta?.day !== usage.day
    ) {
      clearNotification(notification.id);
    }
  }

  if (usage.limit_usd > 0) {
    const atLimit = usage.percent >= 100;
    if (atLimit || usage.percent >= usage.warn_percent) {
      const alertKey = `${atLimit ? 'limit' : 'warn'}:${usage.day}`;
      const existing = getNotification(dailyId);
      const thresholdLabel = atLimit ? 'daily limit' : `${usage.warn_percent}% of daily limit`;
      raiseNotification({
        id: dailyId,
        kind: 'usage.daily',
        severity: atLimit ? 'error' : 'warning',
        alert_key: alertKey,
        resurface: !!(existing?.dismissed && existing.alert_key !== alertKey),
        title: `${label} spend at ${thresholdLabel}`,
        body: `$${usage.spend_usd.toFixed(2)} of $${usage.limit_usd.toFixed(2)} · resets in ${formatCountdown(usage.seconds_until_reset)}`,
        dismissible: true,
        meta: {
          assistant,
          metric: 'daily-spend',
          day: usage.day,
          spend_usd: usage.spend_usd,
          limit_usd: usage.limit_usd,
          percent: usage.percent,
          warn_percent: usage.warn_percent,
          resets_at: usage.resets_at,
        },
      });
    }
  }

  const quota = usage.provider_quota?.primary;
  if (!quota) return;
  const quotaWindowKey = String(Math.floor(Date.parse(quota.resets_at) / 1000));
  const quotaId = `usage.quota.${assistant}.${quotaWindowKey}`;
  for (const notification of listNotifications({ includeDismissed: true })) {
    if (
      notification.kind === 'usage.quota'
      && notification.meta?.assistant === assistant
      && notification.meta?.window_key !== quotaWindowKey
    ) {
      clearNotification(notification.id);
    }
  }
  const atQuota = quota.used_percent >= 100 || usage.provider_quota?.spend_control_reached === true;
  if (!atQuota && quota.used_percent < settings.quotaWarnPercent) return;
  const alertKey = `${atQuota ? 'limit' : 'warn'}:${quotaWindowKey}`;
  const existing = getNotification(quotaId);
  raiseNotification({
    id: quotaId,
    kind: 'usage.quota',
    severity: atQuota ? 'error' : 'warning',
    alert_key: alertKey,
    resurface: !!(existing?.dismissed && existing.alert_key !== alertKey),
    title: `Codex provider quota at ${atQuota ? 'limit' : `${settings.quotaWarnPercent}% warning`}`,
    body: `${quota.used_percent.toFixed(1)}% used · ${quota.window_minutes}-minute window resets ${new Date(quota.resets_at).toLocaleString()}`,
    dismissible: true,
    meta: {
      assistant,
      metric: 'provider-quota',
      window_key: quotaWindowKey,
      used_percent: quota.used_percent,
      warn_percent: settings.quotaWarnPercent,
      window_minutes: quota.window_minutes,
      resets_at: quota.resets_at,
    },
  });
}

export async function checkDailyUsage(): Promise<void> {
  try {
    await Promise.all([
      checkAssistantUsage('claude-code'),
      checkAssistantUsage('codex-cli'),
    ]);
  } catch (err) {
    log.warn({ err }, 'Failed to check assistant usage');
  }
}

export function startUsageWatcher(): void {
  if (timer) return;
  void checkDailyUsage();
  timer = setInterval(() => void checkDailyUsage(), INTERVAL_MS);
  timer.unref?.();
}

export function stopUsageWatcher(): void {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
}
