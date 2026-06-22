import { useEffect, useRef, useState } from 'preact/hooks'
import { Palette, RotateCcw } from 'lucide-preact'
import clsx from 'clsx'
import {
  CONTENT_CODE_CHROMES,
  CONTENT_CODE_THEMES,
  CONTENT_THEMES,
  type ContentCodeChrome,
  type ContentCodeTheme,
  type ContentTheme,
} from './lib'
import { deleteProjectMetadataField, setProjectMetadataField } from '../../lib/api'
import { type DiagramTheme, getDiagramTheme } from '../../lib/exportPreferences'
import { ContentStylePicker, type PickerRow } from './ContentStylePicker'
import styles from './ProjectContentStyleCard.module.css'

type DiagramThemeWithDefault = '' | DiagramTheme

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
const DIAGRAM_THEME_LABELS: Record<Exclude<DiagramThemeWithDefault, ''>, string> = {
  neutral: 'Neutral',
  light: 'Light',
  dark: 'Dark',
  forest: 'Forest',
  ocean: 'Ocean',
}

const BUILTIN_DEFAULT_SENTINEL = '__builtin'
type WithBuiltin<T extends string> = T | typeof BUILTIN_DEFAULT_SENTINEL

interface Props {
  projectId: string
  projectMetadata?: Record<string, string> | null
  onSaved: (nextMetadata: Record<string, string>) => void
  /** Class for the trigger button. Typically the page's nav-button style. */
  buttonClass?: string
}

/**
 * Project-level content styling button + popover. Mirrors the per-memory
 * popover but "clear" maps to the built-in default (no parent above project).
 */
export function ProjectContentStyleCard({ projectId, projectMetadata, onSaved, buttonClass }: Props) {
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

  async function applyField(field: string, value: string) {
    setSaving(true)
    setError(null)
    try {
      const next: Record<string, string> = { ...(projectMetadata ?? {}) }
      if (value === '') {
        await deleteProjectMetadataField(projectId, field)
        delete next[field]
      } else {
        await setProjectMetadataField(projectId, field, value)
        next[field] = value
      }
      onSaved(next)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save')
    } finally {
      setSaving(false)
    }
  }

  // Clear all four styling fields so every row falls back to its built-in /
  // global default. Only touches keys we own — other project metadata is
  // preserved.
  const STYLING_FIELDS = ['content.theme', 'content.code_theme', 'content.code_chrome', 'export-image-theme'] as const
  async function resetAll() {
    setSaving(true)
    setError(null)
    try {
      const next: Record<string, string> = { ...(projectMetadata ?? {}) }
      for (const field of STYLING_FIELDS) {
        if (next[field] !== undefined) {
          await deleteProjectMetadataField(projectId, field)
          delete next[field]
        }
      }
      onSaved(next)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to reset')
    } finally {
      setSaving(false)
    }
  }
  const hasAnyOverride = STYLING_FIELDS.some((f) => projectMetadata?.[f] !== undefined)

  function rowFor<T extends string>(
    label: string,
    options: readonly T[],
    labels: Record<T, string>,
    metaKey: string,
    builtinDefault: T,
    cycleHotkey: string,
  ): PickerRow<WithBuiltin<T>> {
    const raw = projectMetadata?.[metaKey] as T | undefined
    const value: WithBuiltin<T> = raw && (options as readonly string[]).includes(raw)
      ? (raw as WithBuiltin<T>)
      : BUILTIN_DEFAULT_SENTINEL
    const pills: { value: WithBuiltin<T>; label: string; hint?: string }[] = [
      { value: BUILTIN_DEFAULT_SENTINEL, label: 'Built-in default', hint: `→ ${labels[builtinDefault]}` },
      ...options.map((opt) => ({ value: opt as WithBuiltin<T>, label: labels[opt] })),
    ]
    return {
      label,
      hint: value === BUILTIN_DEFAULT_SENTINEL ? ` → ${labels[builtinDefault]}` : undefined,
      options: pills,
      value,
      onPick: (next) => {
        if (next === BUILTIN_DEFAULT_SENTINEL) applyField(metaKey, '')
        else applyField(metaKey, next as T)
      },
      cycleHotkey,
      onCycle: () => {
        const idx = options.indexOf((raw ?? options[0]) as T)
        const next = options[(idx + 1) % options.length]
        applyField(metaKey, next)
      },
    }
  }

  function diagramRow(): PickerRow {
    const raw = projectMetadata?.['export-image-theme'] as DiagramTheme | undefined
    const realOptions: DiagramTheme[] = ['neutral', 'light', 'dark', 'forest', 'ocean']
    const value: WithBuiltin<DiagramTheme> = raw && realOptions.includes(raw)
      ? (raw as WithBuiltin<DiagramTheme>)
      : BUILTIN_DEFAULT_SENTINEL
    const globalTheme = getDiagramTheme()
    const pills: { value: WithBuiltin<DiagramTheme>; label: string; hint?: string }[] = [
      { value: BUILTIN_DEFAULT_SENTINEL, label: 'Global default', hint: `→ ${DIAGRAM_THEME_LABELS[globalTheme]}` },
      ...realOptions.map((opt) => ({ value: opt as WithBuiltin<DiagramTheme>, label: DIAGRAM_THEME_LABELS[opt] })),
    ]
    return {
      label: 'Diagram',
      hint: value === BUILTIN_DEFAULT_SENTINEL ? ` → ${DIAGRAM_THEME_LABELS[globalTheme]} · global` : undefined,
      options: pills,
      value,
      onPick: (next) => {
        if (next === BUILTIN_DEFAULT_SENTINEL) applyField('export-image-theme', '')
        else applyField('export-image-theme', next as DiagramTheme)
      },
      cycleHotkey: 'D',
      onCycle: () => {
        const idx = realOptions.indexOf((raw ?? realOptions[0]) as DiagramTheme)
        const next = realOptions[(idx + 1) % realOptions.length]
        applyField('export-image-theme', next)
      },
    }
  }

  const rows: PickerRow[] = [
    rowFor<ContentTheme>('Theme', CONTENT_THEMES, THEME_LABELS, 'content.theme', 'default', 'T') as PickerRow,
    rowFor<ContentCodeTheme>('Code', CONTENT_CODE_THEMES, CODE_THEME_LABELS, 'content.code_theme', 'github', 'C') as PickerRow,
    rowFor<ContentCodeChrome>('Chrome', CONTENT_CODE_CHROMES, CODE_CHROME_LABELS, 'content.code_chrome', 'plain', 'H') as PickerRow,
    diagramRow(),
  ]

  return (
    <div class={styles.root} ref={rootRef}>
      <button
        type="button"
        class={clsx(buttonClass, open && styles.btnActive)}
        onClick={() => setOpen((v) => !v)}
        title="Content styling defaults for this project"
        aria-haspopup="dialog"
        aria-expanded={open}
      >
        <Palette size={13} /> Style
      </button>

      {open && (
        <div class={styles.popover} role="dialog" aria-label="Project content styling">
          <header class={styles.popoverHeader}>
            <div class={styles.popoverHeaderRow}>
              <span class={styles.popoverTitle}>Content styling</span>
              <button
                type="button"
                class={styles.resetBtn}
                onClick={resetAll}
                disabled={saving || !hasAnyOverride}
                title={hasAnyOverride ? 'Clear every styling field for this project' : 'Already using defaults'}
              >
                <RotateCcw size={11} /> Reset
              </button>
            </div>
            <span class={styles.popoverSubtitle}>Defaults for every memory in this project. Individual memories can override.</span>
          </header>
          <ContentStylePicker rows={rows} saving={saving} error={error} />
        </div>
      )}
    </div>
  )
}
