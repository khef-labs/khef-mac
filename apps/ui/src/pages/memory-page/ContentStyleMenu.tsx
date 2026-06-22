import { useEffect, useMemo, useRef, useState } from 'preact/hooks'
import { Palette, RotateCcw } from 'lucide-preact'
import clsx from 'clsx'
import {
  CONTENT_CODE_CHROMES,
  CONTENT_CODE_THEMES,
  CONTENT_THEMES,
  resolveContentStyle,
  type ContentCodeChrome,
  type ContentCodeTheme,
  type ContentStyleSelection,
  type ContentTheme,
} from './lib'
import { getMemory, updateMemory } from '../../lib/api'
import type { Memory } from '../../types'
import { type DiagramTheme, getDiagramTheme } from '../../lib/exportPreferences'
import { ContentStylePicker, type PickerRow } from './ContentStylePicker'
import styles from './ContentStyleMenu.module.css'

type DiagramThemeOrAuto = '' | DiagramTheme

const DIAGRAM_THEMES: readonly DiagramThemeOrAuto[] = ['', 'neutral', 'light', 'dark', 'forest', 'ocean'] as const

const THEME_LABELS: Record<ContentTheme, string> = {
  default: 'Default',
  sunrise: 'Sunrise',
  oceanic: 'Oceanic',
  forest: 'Forest',
  synthwave: 'Synthwave',
  sepia: 'Sepia',
}
const CODE_THEME_LABELS: Record<ContentCodeTheme, string> = {
  github: 'GitHub Dark',
  dracula: 'Dracula',
  monokai: 'Monokai',
  solarized: 'Solarized',
  nord: 'Nord',
  tokyo: 'Tokyo Night',
  pastel: 'Pastel',
}
const CODE_CHROME_LABELS: Record<ContentCodeChrome, string> = {
  plain: 'Plain',
  bar: 'Language bar',
  stripe: 'Side stripe',
  glow: 'Soft glow',
}
const DIAGRAM_THEME_LABELS: Record<Exclude<DiagramThemeOrAuto, ''>, string> = {
  neutral: 'Neutral',
  light: 'Light',
  dark: 'Dark',
  forest: 'Forest',
  ocean: 'Ocean',
}

const PROJECT_DEFAULT_SENTINEL = '__project'
type WithProjectDefault<T extends string> = T | typeof PROJECT_DEFAULT_SENTINEL

interface Props {
  memory: Memory | null
  /** Current resolved selection (after cascade). Used to highlight the active pill. */
  current: ContentStyleSelection
  projectMetadata?: Record<string, string> | null
  onSaved?: (next: Memory) => void
  buttonClass?: string
}

export function ContentStyleMenu({ memory, current, projectMetadata, onSaved, buttonClass }: Props) {
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onDocClick = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDocClick)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDocClick)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  // Project-resolved selection ignoring per-memory overrides.
  // Used to label the "Use project default" pill so the user can see what
  // they'd fall back to without clicking through.
  const projectResolved = useMemo(
    () => resolveContentStyle(null, projectMetadata),
    [projectMetadata],
  )
  const projectDiagramTheme: DiagramTheme | null = pickDiagramTheme(projectMetadata?.['export-image-theme'])

  // Per-memory raw values. '' / undefined means "follow project default".
  const memTheme = memory?.metadata?.['content.theme'] as ContentTheme | undefined
  const memCodeTheme = memory?.metadata?.['content.code_theme'] as ContentCodeTheme | undefined
  const memChrome = memory?.metadata?.['content.code_chrome'] as ContentCodeChrome | undefined
  const memDiagram = memory?.metadata?.['export-image-theme'] as DiagramTheme | undefined

  async function applyMetadata(patch: Record<string, string>) {
    if (!memory) return
    setSaving(true)
    setError(null)
    try {
      const nextMetadata: Record<string, string> = { ...(memory.metadata ?? {}) }
      for (const [k, v] of Object.entries(patch)) {
        if (v === '') delete nextMetadata[k]
        else nextMetadata[k] = v
      }
      await updateMemory(memory.project_id, memory.id, { metadata: nextMetadata })
      // PATCH returns a compact response; refetch the full memory.
      const fresh = await getMemory(memory.id, memory.project_id)
      onSaved?.(fresh)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save')
    } finally {
      setSaving(false)
    }
  }

  // Clear every per-memory styling key so each row cascades back to the
  // project default (or built-in default if the project doesn't override).
  const STYLING_FIELDS = ['content.theme', 'content.code_theme', 'content.code_chrome', 'export-image-theme'] as const
  const hasAnyOverride = STYLING_FIELDS.some((f) => memory?.metadata?.[f] !== undefined)
  function resetAll() {
    return applyMetadata(Object.fromEntries(STYLING_FIELDS.map((f) => [f, ''])))
  }

  // Each per-memory row supports a leading "Use project default" pill, which
  // clears the memory's metadata for that field (cascading back to the project,
  // then the built-in default).
  function pickerRowFor<T extends string>(
    label: string,
    options: readonly T[],
    labels: Record<T, string>,
    memValue: T | undefined,
    metaKey: string,
    /** Project-resolved value, shown as the hint on the project-default pill */
    projectFallback: T,
    projectKeySet: boolean,
    cycleHotkey: string,
  ): PickerRow<WithProjectDefault<T>> {
    const value: WithProjectDefault<T> = memValue !== undefined && memValue !== ''
      ? (memValue as WithProjectDefault<T>)
      : PROJECT_DEFAULT_SENTINEL
    const projectHint = projectKeySet ? labels[projectFallback] : `${labels[projectFallback]} · global`
    const pills: { value: WithProjectDefault<T>; label: string; hint?: string }[] = [
      { value: PROJECT_DEFAULT_SENTINEL, label: `Project default`, hint: `→ ${projectHint}` },
      ...options.map((opt) => ({ value: opt as WithProjectDefault<T>, label: labels[opt] })),
    ]
    return {
      label,
      hint: value === PROJECT_DEFAULT_SENTINEL ? ` → ${projectHint}` : undefined,
      options: pills,
      value,
      onPick: (next) => {
        if (next === PROJECT_DEFAULT_SENTINEL) applyMetadata({ [metaKey]: '' })
        else applyMetadata({ [metaKey]: next as T })
      },
      cycleHotkey,
      onCycle: () => {
        // Cycle through real options only (skip the sentinel, that's a discrete
        // choice). Wrap from end → first option.
        const idx = options.indexOf((memValue ?? options[0]) as T)
        const next = options[(idx + 1) % options.length]
        applyMetadata({ [metaKey]: next })
      },
    }
  }

  const rows: PickerRow[] = [
    pickerRowFor<ContentTheme>(
      'Theme', CONTENT_THEMES, THEME_LABELS, memTheme,
      'content.theme', projectResolved.theme,
      !!projectMetadata?.['content.theme'], 'T',
    ) as PickerRow,
    pickerRowFor<ContentCodeTheme>(
      'Code', CONTENT_CODE_THEMES, CODE_THEME_LABELS, memCodeTheme,
      'content.code_theme', projectResolved.codeTheme,
      !!projectMetadata?.['content.code_theme'], 'C',
    ) as PickerRow,
    pickerRowFor<ContentCodeChrome>(
      'Chrome', CONTENT_CODE_CHROMES, CODE_CHROME_LABELS, memChrome,
      'content.code_chrome', projectResolved.codeChrome,
      !!projectMetadata?.['content.code_chrome'], 'H',
    ) as PickerRow,
    diagramRow(),
  ]

  function diagramRow(): PickerRow {
    const value: WithProjectDefault<DiagramTheme> = memDiagram ?? PROJECT_DEFAULT_SENTINEL
    const globalTheme = getDiagramTheme()
    const projectHintTheme = projectDiagramTheme ?? globalTheme
    const projectHintSource = projectDiagramTheme ? 'project' : 'global'
    const projectHintLabel = `${DIAGRAM_THEME_LABELS[projectHintTheme]} · ${projectHintSource}`
    const realOptions = DIAGRAM_THEMES.filter((t): t is DiagramTheme => t !== '')
    const pills: { value: WithProjectDefault<DiagramTheme>; label: string; hint?: string }[] = [
      { value: PROJECT_DEFAULT_SENTINEL, label: 'Project default', hint: `→ ${projectHintLabel}` },
      ...realOptions.map((opt) => ({ value: opt as WithProjectDefault<DiagramTheme>, label: DIAGRAM_THEME_LABELS[opt] })),
    ]
    return {
      label: 'Diagram',
      hint: value === PROJECT_DEFAULT_SENTINEL ? ` → ${projectHintLabel}` : undefined,
      options: pills,
      value,
      onPick: (next) => {
        if (next === PROJECT_DEFAULT_SENTINEL) applyMetadata({ 'export-image-theme': '' })
        else applyMetadata({ 'export-image-theme': next as DiagramTheme })
      },
      cycleHotkey: 'D',
      onCycle: () => {
        const idx = realOptions.indexOf((memDiagram ?? realOptions[0]) as DiagramTheme)
        const next = realOptions[(idx + 1) % realOptions.length]
        applyMetadata({ 'export-image-theme': next })
      },
    }
  }

  // Currently shown to highlight the active doc theme on the button — kept for
  // future use (e.g., colored palette icon). Reference `current` to suppress
  // the unused warning while keeping the prop semantically meaningful.
  void current

  return (
    <div class={styles.root} ref={rootRef}>
      <button
        type="button"
        class={clsx(buttonClass, open && styles.btnActive)}
        onClick={() => setOpen((v) => !v)}
        title="Content styling"
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={!memory}
      >
        <Palette size={14} />
      </button>

      {open && (
        <div class={styles.popover} role="dialog" aria-label="Content styling">
          <div class={styles.popoverHeader}>
            <span class={styles.popoverTitle}>Content styling</span>
            <button
              type="button"
              class={styles.resetBtn}
              onClick={resetAll}
              disabled={saving || !hasAnyOverride}
              title={hasAnyOverride ? 'Clear every memory styling override' : 'Already using project defaults'}
            >
              <RotateCcw size={11} /> Reset
            </button>
          </div>
          <ContentStylePicker rows={rows} saving={saving} error={error} />
        </div>
      )}
    </div>
  )
}

const DIAGRAM_THEME_VALUES: readonly DiagramTheme[] = ['neutral', 'light', 'dark', 'forest', 'ocean']
function pickDiagramTheme(raw: unknown): DiagramTheme | null {
  return typeof raw === 'string' && (DIAGRAM_THEME_VALUES as readonly string[]).includes(raw)
    ? (raw as DiagramTheme)
    : null
}
