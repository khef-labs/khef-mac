import { query } from '../db/client';
import { getBooleanSetting, getNumberSetting, getStringSetting } from './settings';

export interface UsageBucket {
  day: string;
  hour: number;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  turnCount: number;
}

export interface UsageEvent {
  timestamp?: Date;
  model?: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
}

export interface UsageSettings {
  dailyLimitUsd: number;
  warnPercent: number;
  quotaWarnPercent: number;
  timezone: string;
  bellEnabled: boolean;
}

export type UsageAssistant = 'claude-code' | 'codex-cli';

export interface ProviderQuotaWindow {
  used_percent: number;
  window_minutes: number;
  resets_at: string;
}

export interface ProviderQuota {
  primary: ProviderQuotaWindow;
  secondary: ProviderQuotaWindow | null;
  plan_type: string | null;
  spend_control_reached: boolean | null;
  credits: {
    has_credits: boolean | null;
    unlimited: boolean | null;
    balance: string | null;
  } | null;
  observed_at: string;
}

export interface UnpricedUsageModel {
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
}

export interface TodayUsageModel {
  model: string;
  spend_usd: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
}

export interface TodayUsageResponse {
  assistant: UsageAssistant;
  assistant_label: string;
  day: string;
  timezone: string;
  limit_usd: number;
  warn_percent: number;
  quota_warn_percent: number;
  spend_usd: number;
  percent: number;
  burn_rate_usd_per_hour: number;
  projected_usd: number;
  starts_at: string;
  resets_at: string;
  seconds_until_reset: number;
  by_model: TodayUsageModel[];
  by_hour: Array<{ hour: number; spend_usd: number }>;
  top_sessions: Array<{ nickname: string; project: string | null; spend_usd: number; estimated_cost_complete: boolean; cache_hit_rate: number | null }>;
  provider_quota: ProviderQuota | null;
  unpriced_models: UnpricedUsageModel[];
  estimated_cost_complete: boolean;
}

export type Pricing = {
  input: number;
  output: number;
  cacheRead: number;
  cacheCreate: number;
  longContext?: { threshold: number; inputMultiplier: number; outputMultiplier: number };
};

/** Published API-equivalent prices per million tokens. */
export const MODEL_PRICING: Record<string, Pricing> = {
  'claude-fable-5': { input: 10, output: 50, cacheRead: 1, cacheCreate: 12.5 },
  'claude-opus-5': { input: 5, output: 25, cacheRead: 0.5, cacheCreate: 6.25 },
  'claude-sonnet-5': { input: 2, output: 10, cacheRead: 0.2, cacheCreate: 2.5 },
  'claude-opus-4-8': { input: 5, output: 25, cacheRead: 0.5, cacheCreate: 6.25 },
  'claude-opus-4-7': { input: 5, output: 25, cacheRead: 0.5, cacheCreate: 6.25 },
  'claude-opus-4-6': { input: 5, output: 25, cacheRead: 0.5, cacheCreate: 6.25 },
  'claude-opus-4-5': { input: 5, output: 25, cacheRead: 0.5, cacheCreate: 6.25 },
  'claude-opus-4-1': { input: 15, output: 75, cacheRead: 1.5, cacheCreate: 18.75 },
  'claude-opus-4-0-20250514': { input: 15, output: 75, cacheRead: 1.5, cacheCreate: 18.75 },
  'claude-sonnet-4-6': { input: 3, output: 15, cacheRead: 0.3, cacheCreate: 3.75 },
  'claude-sonnet-4-5-20250929': { input: 3, output: 15, cacheRead: 0.3, cacheCreate: 3.75 },
  'claude-sonnet-4-5-20250514': { input: 3, output: 15, cacheRead: 0.3, cacheCreate: 3.75 },
  'claude-sonnet-4-0-20250514': { input: 3, output: 15, cacheRead: 0.3, cacheCreate: 3.75 },
  'claude-haiku-4-5': { input: 1, output: 5, cacheRead: 0.1, cacheCreate: 1.25 },
  // Official OpenAI API prices verified 2026-08-25. GPT-5.6 Sol cache writes
  // are 1.25x uncached input. Its >272K prompt tier doubles all input
  // categories and applies a 1.5x output multiplier for the full request.
  'gpt-5.6-sol': {
    input: 4,
    output: 20,
    cacheRead: 0.4,
    cacheCreate: 5,
    longContext: { threshold: 272_000, inputMultiplier: 2, outputMultiplier: 1.5 },
  },
  'gpt-5.5': {
    input: 5,
    output: 30,
    cacheRead: 0.5,
    cacheCreate: 0,
    longContext: { threshold: 272_000, inputMultiplier: 2, outputMultiplier: 1.5 },
  },
  'gpt-5.4': {
    input: 2.5,
    output: 15,
    cacheRead: 0.25,
    cacheCreate: 0,
    longContext: { threshold: 272_000, inputMultiplier: 2, outputMultiplier: 1.5 },
  },
  'gpt-5.3-codex': { input: 1.75, output: 14, cacheRead: 0.175, cacheCreate: 0 },
  'gpt-5.2-codex': { input: 1.75, output: 14, cacheRead: 0.175, cacheCreate: 0 },
  'gpt-5-codex': { input: 1.25, output: 10, cacheRead: 0.125, cacheCreate: 0 },
  'gpt-5': { input: 1.25, output: 10, cacheRead: 0.125, cacheCreate: 0 },
  'o3': { input: 2, output: 8, cacheRead: 0.5, cacheCreate: 0 },
  'o4-mini': { input: 1.1, output: 4.4, cacheRead: 0.275, cacheCreate: 0 },
};

const FAMILY_DEFAULT_PRICING: Array<[prefix: string, pricing: Pricing]> = [
  ['claude-fable-', MODEL_PRICING['claude-fable-5']],
  ['claude-opus-', MODEL_PRICING['claude-opus-5']],
  ['claude-sonnet-', MODEL_PRICING['claude-sonnet-4-6']],
  ['claude-haiku-', MODEL_PRICING['claude-haiku-4-5']],
];

export function resolveModelPricing(model: string | null): Pricing | null {
  if (!model) return null;
  let pricing: Pricing | undefined = MODEL_PRICING[model];
  if (!pricing) {
    const datedAlias = Object.keys(MODEL_PRICING)
      .filter((key) => model.startsWith(`${key}-`))
      .sort((a, b) => b.length - a.length)[0];
    if (datedAlias) pricing = MODEL_PRICING[datedAlias];
  }
  if (!pricing) {
    pricing = FAMILY_DEFAULT_PRICING.find(([prefix]) => model.startsWith(prefix))?.[1];
  }
  return pricing ?? null;
}

export function estimateCostWithStatus(
  model: string | null,
  input: number,
  output: number,
  cacheRead: number,
  cacheCreate: number,
): { cost: number; priced: boolean } {
  const pricing = resolveModelPricing(model);
  if (!pricing) return { cost: 0, priced: false };
  const longContext = pricing.longContext && (input + cacheRead + cacheCreate) > pricing.longContext.threshold;
  const inputMultiplier = longContext ? pricing.longContext!.inputMultiplier : 1;
  const outputMultiplier = longContext ? pricing.longContext!.outputMultiplier : 1;
  return {
    cost: (
      (input * pricing.input + cacheRead * pricing.cacheRead + cacheCreate * pricing.cacheCreate) * inputMultiplier
      + output * pricing.output * outputMultiplier
    ) / 1_000_000,
    priced: true,
  };
}

export function estimateCost(
  model: string | null,
  input: number,
  output: number,
  cacheRead: number,
  cacheCreate: number,
): number {
  return estimateCostWithStatus(model, input, output, cacheRead, cacheCreate).cost;
}

export function hostTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

export function normalizeTimezone(timezone?: string | null): string {
  const candidate = timezone?.trim() || hostTimezone();
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: candidate }).format();
    return candidate;
  } catch {
    return hostTimezone();
  }
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

export function getZonedParts(date: Date, timezone: string): ZonedParts {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: normalizeTimezone(timezone),
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return {
    year: Number(values.year),
    month: Number(values.month),
    day: Number(values.day),
    hour: Number(values.hour),
    minute: Number(values.minute),
    second: Number(values.second),
  };
}

function dayString(parts: Pick<ZonedParts, 'year' | 'month' | 'day'>): string {
  return `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
}

export function buildUsageBuckets(
  events: UsageEvent[],
  fallbackTimestamp: Date,
  timezone?: string,
): UsageBucket[] {
  const zone = normalizeTimezone(timezone);
  const safeFallback = Number.isFinite(fallbackTimestamp.getTime())
    ? fallbackTimestamp
    : new Date(0);
  const buckets = new Map<string, UsageBucket>();
  for (const event of events) {
    const total = event.inputTokens + event.outputTokens + event.cacheCreationTokens + event.cacheReadTokens;
    if (total <= 0) continue;
    const timestamp = event.timestamp && Number.isFinite(event.timestamp.getTime())
      ? event.timestamp
      : safeFallback;
    const parts = getZonedParts(timestamp, zone);
    const day = dayString(parts);
    const model = event.model || 'unknown';
    const key = `${day}|${parts.hour}|${model}`;
    const bucket = buckets.get(key) ?? {
      day,
      hour: parts.hour,
      model,
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      turnCount: 0,
    };
    bucket.inputTokens += event.inputTokens;
    bucket.outputTokens += event.outputTokens;
    bucket.cacheCreationTokens += event.cacheCreationTokens;
    bucket.cacheReadTokens += event.cacheReadTokens;
    bucket.turnCount += 1;
    buckets.set(key, bucket);
  }
  return [...buckets.values()];
}

export async function getUsageSettings(assistant: UsageAssistant = 'claude-code'): Promise<UsageSettings> {
  const timezone = normalizeTimezone(await getStringSetting('usage.timezone', hostTimezone()));
  const codex = assistant === 'codex-cli';
  const [dailyLimitUsd, warnPercent, bellEnabled] = await Promise.all([
    getNumberSetting(codex ? 'usage.codex.dailyLimitUsd' : 'usage.dailyLimitUsd', codex ? 0 : 250),
    getNumberSetting(codex ? 'usage.codex.dailyWarnPercent' : 'usage.warnPercent', 85),
    getBooleanSetting(codex ? 'usage.codex.bellEnabled' : 'usage.bellEnabled', true),
  ]);
  const quotaWarnPercent = codex
    ? await getNumberSetting('usage.codex.quotaWarnPercent', 85)
    : warnPercent;
  return { dailyLimitUsd, warnPercent, quotaWarnPercent, timezone, bellEnabled };
}

function timezoneOffsetMs(date: Date, timezone: string): number {
  const p = getZonedParts(date, timezone);
  const representedAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return representedAsUtc - Math.floor(date.getTime() / 1000) * 1000;
}

function zonedMidnightUtc(year: number, month: number, day: number, timezone: string): Date {
  const desired = Date.UTC(year, month - 1, day, 0, 0, 0);
  let result = new Date(desired - timezoneOffsetMs(new Date(desired), timezone));
  result = new Date(desired - timezoneOffsetMs(result, timezone));
  return result;
}

function offsetIso(date: Date, timezone: string): string {
  const p = getZonedParts(date, timezone);
  const offsetMinutes = Math.round(timezoneOffsetMs(date, timezone) / 60_000);
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const absolute = Math.abs(offsetMinutes);
  const offset = `${sign}${String(Math.floor(absolute / 60)).padStart(2, '0')}:${String(absolute % 60).padStart(2, '0')}`;
  return `${dayString(p)}T${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}:${String(p.second).padStart(2, '0')}${offset}`;
}

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

interface UsageRow {
  day: string;
  session_id: string | null;
  nickname: string | null;
  project_handle: string | null;
  model: string;
  hour: number;
  input_tokens: string;
  output_tokens: string;
  cache_creation_tokens: string;
  cache_read_tokens: string;
}

function providerResetIso(value: unknown): string | null {
  const date = typeof value === 'number'
    ? new Date(value * 1000)
    : typeof value === 'string'
      ? new Date(/^\d+$/.test(value) ? Number(value) * 1000 : value)
      : null;
  return date && Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function normalizeProviderWindow(value: unknown): ProviderQuotaWindow | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const usedPercent = Number(raw.used_percent);
  const windowMinutes = Number(raw.window_minutes);
  const resetsAt = providerResetIso(raw.resets_at);
  if (!Number.isFinite(usedPercent) || !Number.isFinite(windowMinutes) || !resetsAt) return null;
  return {
    used_percent: usedPercent,
    window_minutes: windowMinutes,
    resets_at: resetsAt,
  };
}

function normalizeProviderQuota(raw: unknown, observedAt: Date): ProviderQuota | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const primary = normalizeProviderWindow(value.primary);
  if (!primary) return null;
  const creditsRaw = value.credits && typeof value.credits === 'object' && !Array.isArray(value.credits)
    ? value.credits as Record<string, unknown>
    : null;
  return {
    primary,
    secondary: normalizeProviderWindow(value.secondary),
    plan_type: typeof value.plan_type === 'string' ? value.plan_type : null,
    spend_control_reached: typeof value.spend_control_reached === 'boolean'
      ? value.spend_control_reached
      : null,
    credits: creditsRaw ? {
      has_credits: typeof creditsRaw.has_credits === 'boolean' ? creditsRaw.has_credits : null,
      unlimited: typeof creditsRaw.unlimited === 'boolean' ? creditsRaw.unlimited : null,
      balance: typeof creditsRaw.balance === 'string' ? creditsRaw.balance : null,
    } : null,
    observed_at: observedAt.toISOString(),
  };
}

async function getLatestProviderQuota(
  assistant: UsageAssistant,
  now = new Date(),
): Promise<ProviderQuota | null> {
  if (assistant !== 'codex-cli') return null;
  // Scan a few of the newest rows rather than one. A session can hold a quota
  // snapshot whose window has already reset, and reporting a finished window's
  // percentage is worse than reporting nothing — the number looks live but
  // describes a window that closed hours or weeks ago.
  const rows = await query<{
    provider_rate_limits: Record<string, unknown>;
    provider_rate_limits_at: Date;
  }>(`
    SELECT s.provider_rate_limits, s.provider_rate_limits_at
    FROM sessions s
    JOIN assistants a ON a.id = s.assistant_id
    WHERE a.handle = $1
      AND s.provider_rate_limits IS NOT NULL
      AND s.provider_rate_limits_at IS NOT NULL
    ORDER BY s.provider_rate_limits_at DESC
    LIMIT 10
  `, [assistant]);
  for (const row of rows) {
    const quota = normalizeProviderQuota(row.provider_rate_limits, row.provider_rate_limits_at);
    if (quota && Date.parse(quota.primary.resets_at) > now.getTime()) return quota;
  }
  return null;
}

export async function getTodayUsage(
  now = new Date(),
  assistant: UsageAssistant = 'claude-code',
): Promise<TodayUsageResponse> {
  const settings = await getUsageSettings(assistant);
  const local = getZonedParts(now, settings.timezone);
  const day = dayString(local);
  const currentCalendarDay = new Date(Date.UTC(local.year, local.month - 1, local.day));
  const previousCalendarDay = new Date(Date.UTC(local.year, local.month - 1, local.day - 1));
  const previousDay = dayString({
    year: previousCalendarDay.getUTCFullYear(),
    month: previousCalendarDay.getUTCMonth() + 1,
    day: previousCalendarDay.getUTCDate(),
  });
  const start = zonedMidnightUtc(
    currentCalendarDay.getUTCFullYear(),
    currentCalendarDay.getUTCMonth() + 1,
    currentCalendarDay.getUTCDate(),
    settings.timezone,
  );
  const nextCalendarDay = new Date(Date.UTC(local.year, local.month - 1, local.day + 1));
  const reset = zonedMidnightUtc(
    nextCalendarDay.getUTCFullYear(),
    nextCalendarDay.getUTCMonth() + 1,
    nextCalendarDay.getUTCDate(),
    settings.timezone,
  );

  const [rows, kdagRows, providerQuota] = await Promise.all([query<UsageRow>(`
    SELECT
      s.id::text AS session_id,
      s.nickname,
      p.handle AS project_handle,
      d.day::text AS day,
      d.model,
      d.hour,
      SUM(d.input_tokens)::text AS input_tokens,
      SUM(d.output_tokens)::text AS output_tokens,
      SUM(d.cache_creation_tokens)::text AS cache_creation_tokens,
      SUM(d.cache_read_tokens)::text AS cache_read_tokens
    FROM session_usage_daily d
    JOIN sessions s ON s.id = d.session_id
    JOIN assistants a ON a.id = s.assistant_id
    LEFT JOIN projects p ON p.id = s.project_id
    WHERE a.handle = $3
      AND (d.day = $1::date OR (d.day = $2::date AND d.hour = 23))
    GROUP BY s.id, s.nickname, p.handle, d.day, d.model, d.hour
  `, [day, previousDay, assistant]), query<UsageRow>(`
    SELECT NULL::text AS session_id, NULL::text AS nickname, NULL::text AS project_handle,
      to_char(u.recorded_at AT TIME ZONE $3, 'YYYY-MM-DD') AS day, u.model,
      EXTRACT(HOUR FROM u.recorded_at AT TIME ZONE $3)::integer AS hour,
      SUM(u.input_tokens)::text AS input_tokens,
      SUM(u.output_tokens)::text AS output_tokens,
      SUM(u.cache_creation_tokens)::text AS cache_creation_tokens,
      SUM(u.cache_read_tokens)::text AS cache_read_tokens
    FROM kdag.prompt_usage u
    WHERE u.recorded_at >= $1::timestamptz - INTERVAL '1 hour'
      AND u.recorded_at < $2 AND u.assistant_handle = $4
    GROUP BY u.model, to_char(u.recorded_at AT TIME ZONE $3, 'YYYY-MM-DD'),
      EXTRACT(HOUR FROM u.recorded_at AT TIME ZONE $3)
  `, [start, reset, settings.timezone, assistant]), getLatestProviderQuota(assistant, now)]);

  const models = new Map<string, TodayUsageModel>();
  const hours = Array.from({ length: 24 }, (_, hour) => ({ hour, spend_usd: 0 }));
  const sessions = new Map<string, {
    nickname: string;
    project: string | null;
    spend_usd: number;
    estimated_cost_complete: boolean;
    input_tokens: number;
    cache_read_tokens: number;
    cache_creation_tokens: number;
  }>();
  const unpriced = new Map<string, UnpricedUsageModel>();
  let spend = 0;
  let previousDayHour23Spend = 0;

  for (const row of [...rows, ...kdagRows]) {
    const input = Number(row.input_tokens);
    const output = Number(row.output_tokens);
    const cacheCreate = Number(row.cache_creation_tokens);
    const cacheRead = Number(row.cache_read_tokens);
    const estimate = estimateCostWithStatus(row.model, input, output, cacheRead, cacheCreate);
    const rowSpend = estimate.cost;
    if (row.day === previousDay) {
      previousDayHour23Spend += rowSpend;
      continue;
    }
    spend += rowSpend;
    hours[Number(row.hour)].spend_usd += rowSpend;

    if (!estimate.priced) {
      const missing = unpriced.get(row.model) ?? {
        model: row.model,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
      };
      missing.input_tokens += input;
      missing.output_tokens += output;
      missing.cache_read_tokens += cacheRead;
      missing.cache_creation_tokens += cacheCreate;
      unpriced.set(row.model, missing);
    }

    const model = models.get(row.model) ?? {
      model: row.model,
      spend_usd: 0,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
    };
    model.spend_usd += rowSpend;
    model.input_tokens += input;
    model.output_tokens += output;
    model.cache_read_tokens += cacheRead;
    model.cache_creation_tokens += cacheCreate;
    models.set(row.model, model);

    if (row.session_id) {
      const session = sessions.get(row.session_id) ?? {
        nickname: row.nickname || row.session_id.slice(0, 8),
        project: row.project_handle,
        spend_usd: 0,
        estimated_cost_complete: true,
        input_tokens: 0,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
      };
      session.spend_usd += rowSpend;
      session.estimated_cost_complete &&= estimate.priced;
      session.input_tokens += input;
      session.cache_read_tokens += cacheRead;
      session.cache_creation_tokens += cacheCreate;
      sessions.set(row.session_id, session);
    }
  }

  const previousHourSpend = local.hour === 0
    ? previousDayHour23Spend
    : hours[local.hour - 1].spend_usd;
  const previousWeight = (60 - local.minute) / 60;
  // Hour buckets preserve the exact current-hour spend. Assuming the previous
  // hour was evenly distributed, this estimates spend in the trailing 60
  // minutes. At midnight the previous slice comes from yesterday's hour 23.
  const burnRate = hours[local.hour].spend_usd + previousHourSpend * previousWeight;
  const secondsUntilReset = Math.max(0, Math.floor((reset.getTime() - now.getTime()) / 1000));
  const projected = spend + burnRate * (secondsUntilReset / 3600);
  const limit = settings.dailyLimitUsd;

  return {
    assistant,
    assistant_label: assistant === 'codex-cli' ? 'Codex' : 'Claude',
    day,
    timezone: settings.timezone,
    limit_usd: limit,
    warn_percent: settings.warnPercent,
    quota_warn_percent: settings.quotaWarnPercent,
    spend_usd: roundMoney(spend),
    percent: limit > 0 ? Math.round((spend / limit) * 1000) / 10 : 0,
    burn_rate_usd_per_hour: roundMoney(burnRate),
    projected_usd: roundMoney(projected),
    starts_at: offsetIso(start, settings.timezone),
    resets_at: offsetIso(reset, settings.timezone),
    seconds_until_reset: secondsUntilReset,
    by_model: [...models.values()]
      .map((model) => ({ ...model, spend_usd: roundMoney(model.spend_usd) }))
      .sort((a, b) => b.spend_usd - a.spend_usd),
    by_hour: hours.map((hour) => ({ ...hour, spend_usd: roundMoney(hour.spend_usd) })),
    top_sessions: [...sessions.values()]
      .map((session) => ({
        nickname: session.nickname,
        project: session.project,
        spend_usd: roundMoney(session.spend_usd),
        estimated_cost_complete: session.estimated_cost_complete,
        cache_hit_rate: session.input_tokens + session.cache_read_tokens + session.cache_creation_tokens > 0
          ? session.cache_read_tokens / (session.input_tokens + session.cache_read_tokens + session.cache_creation_tokens)
          : null,
      }))
      .sort((a, b) => b.spend_usd - a.spend_usd)
      .slice(0, 10),
    provider_quota: providerQuota,
    unpriced_models: [...unpriced.values()],
    estimated_cost_complete: unpriced.size === 0,
  };
}
