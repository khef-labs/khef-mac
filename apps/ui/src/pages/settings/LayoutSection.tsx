import { ChevronDown } from 'lucide-preact'
import { useState, useEffect, useCallback } from 'preact/hooks'
import { useSettings } from './useSettings'
import { lightPalettes, type ColorMode, type LightPalette } from '../../lib/settings'
import styles from './SettingsShared.module.css'

export function LayoutSection() {
  const { settings, loading, saving, error, success, save, getDescription, clearMessages } = useSettings()
  const [lightPalette, setLightPalette] = useState<LightPalette>('classic')
  const [colorMode, setColorMode] = useState<ColorMode>('system')
  const [pageWidth, setPageWidth] = useState('')
  const [boardMaxWidth, setBoardMaxWidth] = useState('')
  const [showPageMetaFooter, setShowPageMetaFooter] = useState(true)

  useEffect(() => {
    if (settings) {
      setLightPalette(settings.layout.lightPalette)
      setColorMode(settings.layout.colorMode)
      setPageWidth(String(settings.layout.pageWidth))
      setBoardMaxWidth(String(settings.layout.boardMaxWidth))
      setShowPageMetaFooter(settings.layout.showPageMetaFooter)
    }
  }, [settings])

  const handleSave = useCallback(async () => {
    const pw = parseInt(pageWidth, 10)
    const bw = parseInt(boardMaxWidth, 10)
    if (isNaN(pw) || pw < 400 || pw > 2000) return
    if (isNaN(bw) || bw < 600 || bw > 3000) return
    await save({ layout: { colorMode, lightPalette, pageWidth: pw, boardMaxWidth: bw, showPageMetaFooter } })
  }, [colorMode, lightPalette, pageWidth, boardMaxWidth, showPageMetaFooter, save])

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 's') {
        e.preventDefault()
        handleSave()
      } else if (e.key === 'Escape') {
        e.preventDefault()
        if (settings) {
          setLightPalette(settings.layout.lightPalette)
          setColorMode(settings.layout.colorMode)
          setPageWidth(String(settings.layout.pageWidth))
          setBoardMaxWidth(String(settings.layout.boardMaxWidth))
          setShowPageMetaFooter(settings.layout.showPageMetaFooter)
        }
        clearMessages()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [handleSave, settings, clearMessages])

  const hasChanges = settings
    ? lightPalette !== settings.layout.lightPalette ||
      colorMode !== settings.layout.colorMode ||
      pageWidth !== String(settings.layout.pageWidth) ||
      boardMaxWidth !== String(settings.layout.boardMaxWidth) ||
      showPageMetaFooter !== settings.layout.showPageMetaFooter
    : false

  if (loading) return <div class={styles.description}>Loading...</div>

  return (
    <>
      <div class={styles.section}>
        <div class={styles.field}>
          <label class={styles.label} htmlFor="colorMode">Color mode</label>
          <div class={styles.modelSelectWrap} style={{ maxWidth: 200 }}>
            <select id="colorMode" class={styles.select} value={colorMode}
              onChange={(event) => setColorMode(event.currentTarget.value as ColorMode)}>
              <option value="system">Follow system</option>
              <option value="light">Light</option>
              <option value="dark">Dark</option>
            </select>
            <ChevronDown class={styles.modelSelectIcon} size={16} aria-hidden="true" />
          </div>
        </div>
        <div class={styles.field}>
          <label class={styles.label} htmlFor="lightPalette">Light palette</label>
          <div class={styles.modelSelectWrap} style={{ maxWidth: 200 }}>
            <select id="lightPalette" class={styles.select} value={lightPalette}
              onChange={(event) => setLightPalette(event.currentTarget.value as LightPalette)}>
              {Object.entries(lightPalettes).map(([value, label]) => (
                <option key={value} value={value}>{label}</option>
              ))}
            </select>
            <ChevronDown class={styles.modelSelectIcon} size={16} aria-hidden="true" />
          </div>
        </div>
        <div class={styles.field}>
          <label class={styles.label} htmlFor="pageWidth">
            Page Width (pixels)
          </label>
          <input
            id="pageWidth"
            class={styles.input}
            type="number"
            min="400"
            max="2000"
            step="50"
            value={pageWidth}
            onInput={(e) => setPageWidth((e.target as HTMLInputElement).value)}
          />
          {getDescription('layout.pageWidth') && (
            <p class={styles.description}>{getDescription('layout.pageWidth')}</p>
          )}
        </div>
        <div class={styles.field}>
          <label class={styles.label} htmlFor="boardMaxWidth">
            Board View Width (pixels)
          </label>
          <input
            id="boardMaxWidth"
            class={styles.input}
            type="number"
            min="600"
            max="3000"
            step="100"
            value={boardMaxWidth}
            onInput={(e) => setBoardMaxWidth((e.target as HTMLInputElement).value)}
          />
          {getDescription('layout.boardMaxWidth') && (
            <p class={styles.description}>{getDescription('layout.boardMaxWidth')}</p>
          )}
        </div>
        <div class={styles.field}>
          <label class={styles.label} htmlFor="showPageMetaFooter">
            Dev Tools Toolbar
          </label>
          <div class={styles.toggleRow}>
            <button
              id="showPageMetaFooter"
              type="button"
              class={`${styles.toggle} ${showPageMetaFooter ? styles.toggleOn : ''}`}
              onClick={() => setShowPageMetaFooter((value) => !value)}
              role="switch"
              aria-checked={showPageMetaFooter}
            >
              <span class={styles.toggleSlider} />
            </button>
            <span class={styles.toggleLabel}>{showPageMetaFooter ? 'Shown' : 'Hidden'}</span>
          </div>
          {getDescription('layout.showPageMetaFooter') && (
            <p class={styles.description}>{getDescription('layout.showPageMetaFooter')}</p>
          )}
        </div>
      </div>

      {error && <div class={styles.error}>{error}</div>}
      {success && <div class={styles.success}>Settings saved successfully</div>}

      {hasChanges && (
        <div class={styles.actions}>
          <button class={styles.saveButton} onClick={handleSave} disabled={saving}>
            {saving ? 'Saving...' : 'Save Settings'}
          </button>
          <span class={styles.shortcutHint}>⌘S</span>
        </div>
      )}
    </>
  )
}
