export const CONTEXT_WARNING_TOKENS = 700_000
export const CONTEXT_CRITICAL_TOKENS = 900_000

export type ContextUsageLevel = 'normal' | 'warning' | 'critical'

export function getContextUsageLevel(tokens: number | null | undefined): ContextUsageLevel {
  if (tokens != null && tokens >= CONTEXT_CRITICAL_TOKENS) return 'critical'
  if (tokens != null && tokens >= CONTEXT_WARNING_TOKENS) return 'warning'
  return 'normal'
}
