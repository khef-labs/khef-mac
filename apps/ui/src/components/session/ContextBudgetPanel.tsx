import { useEffect, useState } from 'preact/hooks'
import { ChevronDown, ChevronRight, AlertTriangle } from 'lucide-preact'
import type { SessionContextBudget, ContextBudgetRow } from '../../types/api'
import styles from './ContextBudgetPanel.module.css'

export interface ContextBudgetLoad {
  budget: SessionContextBudget
  /** Extra line under the lede, e.g. project-level baseline stats. */
  note?: string
}

interface ContextBudgetPanelProps {
  /** Re-fetches when this changes (session id or project id). */
  reloadKey: string
  load: () => Promise<ContextBudgetLoad>
  /** Header title. Default "Context budget". */
  title?: string
  /** Lede paragraph. Default describes a session's window. */
  lede?: string
  /** The chip's window total, for the share column when the baseline is not measured. */
  contextWindowTokens?: number | null
  testIdPrefix?: string
}

function fmt(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`
  return String(n)
}

function signed(n: number): string {
  return n < 0 ? `-${fmt(-n)}` : fmt(n)
}

const UNAVAILABLE_LABELS: Record<string, string> = {
  provider_system_prompt: "Claude Code's own system prompt",
  environment_and_system_reminders: 'environment and system reminders',
  first_user_message: 'the first user message',
  skills_listing_overhead: 'skills listing framing',
}

function RowFiles({ row }: { row: ContextBudgetRow }) {
  if (!row.top_files || row.top_files.length === 0) return null
  return (
    <ul class={styles.files}>
      {row.top_files.map((f) => (
        <li key={f.path} class={styles.file}>
          {/*
            Knowledge and rules files are generated from khef memories, so link
            to the memory and show its title — the path is the implementation
            detail, kept in the tooltip. Files with no matching memory (hand
            maintained ones, or a memory deleted since the last sync) fall back
            to the plain path.
          */}
          {f.memory_id ? (
            <a
              class={styles.fileLink}
              href={`/memories/${f.memory_id}`}
              title={f.path}
              onClick={(e) => e.stopPropagation()}
            >
              {f.memory_title || f.memory_handle}
            </a>
          ) : (
            <code class={styles.filePath} title={f.path}>{f.path}</code>
          )}
          <span class={styles.fileChars}>~{fmt(Math.ceil(f.chars / 4))}</span>
        </li>
      ))}
    </ul>
  )
}

/**
 * Collapsible "Context budget" section for the session page: explains the
 * measured baseline (the window before any work in the current cycle) by
 * sizing every input khef can see, largest first, with a signed residual and
 * the inputs it cannot size named in the footer.
 */
export function ContextBudgetPanel({
  reloadKey,
  load,
  title = 'Context budget',
  lede = 'What fills the window before any work happens in the current cycle. The baseline is measured from the first turn after the last compaction; each input below is sized from disk at 4 chars per token, except measured rows.',
  contextWindowTokens = null,
  testIdPrefix = 'session-page--context-budget',
}: ContextBudgetPanelProps) {
  const [open, setOpen] = useState(false)
  const [budget, setBudget] = useState<SessionContextBudget | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [expandedRow, setExpandedRow] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    setBudget(null)
    setNote(null)
    setError(null)
    setLoading(true)
    load()
      .then((res) => { if (!cancelled) { setBudget(res.budget); setNote(res.note ?? null) } })
      .catch((err) => { if (!cancelled) setError(err instanceof Error ? err.message : 'Failed to load context budget') })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [reloadKey])

  const baseline = budget?.baseline.tokens ?? null
  const denominator = baseline ?? contextWindowTokens ?? null
  const share = (n: number) => (denominator && denominator > 0 ? `${Math.round((n / denominator) * 100)}%` : '')

  const headline = (() => {
    if (loading) return 'Loading…'
    if (error) return 'Unavailable'
    if (!budget) return ''
    const explained = fmt(budget.estimated_tokens)
    if (baseline == null) return `${explained} of known inputs · baseline not measured`
    const residual = budget.residual_tokens ?? 0
    return `Baseline ${fmt(baseline)} · ${explained} explained · ${residual < 0 ? 'estimates exceed by ' : ''}${signed(Math.abs(residual))} ${residual < 0 ? '' : 'unexplained'}`.trim()
  })()

  return (
    <section class={styles.panel} data-testid={testIdPrefix}>
      <button type="button" class={styles.header} onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        <span class={styles.title}>{title}</span>
        <span class={styles.headline} data-testid={`${testIdPrefix}-headline`}>{headline}</span>
      </button>

      {open && (
        <div class={styles.body}>
          {error && <div class={styles.errorText}>{error}</div>}
          {budget && (
            <>
              <p class={styles.lede}>{lede}</p>
              {note && <p class={styles.lede} data-testid={`${testIdPrefix}-note`}>{note}</p>}
              <table class={styles.table}>
                <thead>
                  <tr>
                    <th>Input</th>
                    <th class={styles.num}>Files</th>
                    <th class={styles.num}>Chars</th>
                    <th class={styles.num}>~Tokens</th>
                    <th class={styles.num}>Share</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {budget.estimates.map((row) => {
                    const expandable = !!row.top_files && row.top_files.length > 0
                    const isOpen = expandedRow === row.key
                    return (
                      <>
                        <tr
                          key={row.key}
                          class={`${styles.row}${expandable ? ` ${styles.rowExpandable}` : ''}${row.status === 'unavailable' ? ` ${styles.rowUnavailable}` : ''}`}
                          onClick={expandable ? () => setExpandedRow(isOpen ? null : row.key) : undefined}
                          data-testid={`${testIdPrefix}-row-${row.key}`}
                        >
                          <td class={styles.label}>
                            {expandable && (isOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />)}
                            {row.label}
                          </td>
                          <td class={styles.num}>{row.status === 'unavailable' || row.source === 'measured' ? '' : row.files}</td>
                          <td class={styles.num}>{row.status === 'unavailable' ? '' : row.source === 'measured' ? <span class={styles.muted}>measured</span> : row.chars.toLocaleString()}</td>
                          <td class={styles.num}>{row.status === 'unavailable' ? 'n/a' : `~${fmt(row.est_tokens)}`}</td>
                          <td class={styles.num}>{row.status === 'unavailable' ? '' : share(row.est_tokens)}</td>
                          <td class={styles.status}>
                            {row.status !== 'ok' && (
                              <span class={`${styles.badge} ${row.status === 'partial' ? styles.badgePartial : styles.badgeUnavailable}`} title={row.error}>
                                <AlertTriangle size={11} /> {row.status}
                              </span>
                            )}
                          </td>
                        </tr>
                        {isOpen && (
                          <tr class={styles.filesRow} key={`${row.key}-files`}>
                            <td colSpan={6}><RowFiles row={row} /></td>
                          </tr>
                        )}
                      </>
                    )
                  })}
                </tbody>
                <tfoot>
                  <tr>
                    <td class={styles.label}>Estimated total</td>
                    <td />
                    <td />
                    <td class={styles.num}>~{fmt(budget.estimated_tokens)}</td>
                    <td class={styles.num}>{share(budget.estimated_tokens)}</td>
                    <td />
                  </tr>
                  <tr>
                    <td class={styles.label}>Measured baseline</td>
                    <td />
                    <td />
                    <td class={styles.num}>{baseline == null ? <span class={styles.muted}>not measured</span> : fmt(baseline)}</td>
                    <td class={styles.num}>{baseline == null ? '' : '100%'}</td>
                    <td />
                  </tr>
                  <tr data-testid={`${testIdPrefix}-residual`}>
                    <td class={styles.label}>{budget.residual_tokens != null && budget.residual_tokens < 0 ? 'Estimates exceed the measurement by' : 'Unexplained residual'}</td>
                    <td />
                    <td />
                    <td class={styles.num}>{budget.residual_tokens == null ? <span class={styles.muted}>n/a</span> : fmt(Math.abs(budget.residual_tokens))}</td>
                    <td class={styles.num}>{budget.residual_tokens == null ? '' : share(Math.abs(budget.residual_tokens))}</td>
                    <td />
                  </tr>
                </tfoot>
              </table>
              <div class={styles.footer} data-testid={`${testIdPrefix}-footer`}>
                <div>
                  Not sized here: {budget.unavailable.map((k) => UNAVAILABLE_LABELS[k] ?? k).join(', ')}. The residual covers those, so it is not "system prompt content" on its own.
                </div>
                {budget.manifest ? (
                  <div class={styles.muted}>
                    Tool schemas from manifest generated {new Date(budget.manifest.generated_at).toLocaleString()} ({budget.manifest.tool_count} tools, {budget.manifest.sha256.slice(0, 12)}).
                  </div>
                ) : (
                  <div class={styles.muted}>Tool schemas unavailable: run <code>npm run mcp:build</code> to write the manifest.</div>
                )}
                {(budget.roots.project || budget.roots.user) && (
                  <div class={styles.muted}>
                    Roots: {[budget.roots.project, budget.roots.user].filter(Boolean).map((r) => <code key={r}>{r}</code>)}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </section>
  )
}
