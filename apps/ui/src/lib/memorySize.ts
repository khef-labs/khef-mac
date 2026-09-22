/**
 * Content-size display and the condense threshold.
 *
 * Both the memory card (which warms the size when a memory is large) and the
 * project size filter need the same cutoff. They had it written out separately,
 * which is how the model-to-window table in StatsPage drifted from the API's:
 * two copies agree until one of them is edited.
 *
 * The authority for the number is the `condense-knowledge` kdag job's default
 * threshold, in `apps/api/scripts/kdag/gather-knowledge-candidates.ts`. That
 * script cannot be imported here, so if its DEFAULT_THRESHOLD changes, change
 * CONDENSE_THRESHOLD to match and the card and the filter both follow.
 */

/**
 * Content length at which a knowledge memory becomes a condense candidate.
 * Mirrors DEFAULT_THRESHOLD in gather-knowledge-candidates.ts.
 */
export const CONDENSE_THRESHOLD = 8000

/**
 * Cutoffs offered by the project size filter. The condense threshold is one of
 * them, so "the set the job would consider" is always selectable.
 */
export const SIZE_FILTER_OPTIONS: { value: string; label: string }[] = [
  { value: '', label: 'Any size' },
  { value: '4000', label: '≥ 4k' },
  // Label written out rather than derived: formatSize(8000) is "8.0k", and the
  // trailing zero reads worse than "8k" in a filter dropdown.
  { value: String(CONDENSE_THRESHOLD), label: '≥ 8k' },
  { value: '15000', label: '≥ 15k' },
  { value: '30000', label: '≥ 30k' },
]

/** 940 -> "940", 8545 -> "8.5k", 18711 -> "19k". */
export function formatSize(chars: number): string {
  if (chars < 1000) return String(chars)
  const k = chars / 1000
  return `${k < 10 ? k.toFixed(1) : Math.round(k)}k`
}

/** True when a memory is long enough that the condense job would pick it up. */
export function isCondenseCandidate(chars: number | undefined): boolean {
  return chars !== undefined && chars >= CONDENSE_THRESHOLD
}
