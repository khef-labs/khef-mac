import { useEffect, useMemo, useRef, useState } from 'preact/hooks'
import { BookOpen, ChevronDown, ListTree, Minus, Plus, X } from 'lucide-preact'
import clsx from 'clsx'
import { SpeechControls } from '../../components/shared/SpeechControls'
import { useTtsHighlight } from '../../hooks/useTtsHighlight'
import type { UseSpeechSynthesisReturn } from '../../hooks/useSpeechSynthesis'
import { buildToc } from './lib'
import pageStyles from '../MemoryPage.module.css'
import styles from './MemoryReadingOverlay.module.css'
import { extractSpeechText } from '../../lib/speech-text'
import { speechStartForElement } from '../../lib/speech-ranges'

interface Props {
  memoryId: string
  title: string
  content: string
  html: string
  contentStyleClass: string
  tts: UseSpeechSynthesisReturn
  onClose: () => void
}

type ReadingSettings = { fontSize: number; width: 'narrow' | 'comfortable' | 'wide'; focus: boolean }
const DEFAULT_SETTINGS: ReadingSettings = { fontSize: 18, width: 'comfortable', focus: false }
const SETTINGS_KEY = 'khef-reading-settings'

function readSettings(): ReadingSettings {
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}')
    return {
      fontSize: [16, 18, 20, 22].includes(saved.fontSize) ? saved.fontSize : DEFAULT_SETTINGS.fontSize,
      width: ['narrow', 'comfortable', 'wide'].includes(saved.width) ? saved.width : DEFAULT_SETTINGS.width,
      focus: false,
    }
  } catch {
    return DEFAULT_SETTINGS
  }
}

export function MemoryReadingOverlay({ memoryId, title, content, html, contentStyleClass, tts, onClose }: Props) {
  const [settings, setSettings] = useState<ReadingSettings>(readSettings)
  const [showOutline, setShowOutline] = useState(true)
  const [progress, setProgress] = useState(0)
  const [activeHeading, setActiveHeading] = useState('')
  const focusRef = useRef(settings.focus)
  const onCloseRef = useRef(onClose)
  focusRef.current = settings.focus
  onCloseRef.current = onClose
  const scrollRef = useRef<HTMLDivElement>(null)
  const articleRef = useRef<HTMLElement>(null)
  const readingContentRef = useRef<HTMLDivElement>(null)
  useTtsHighlight(readingContentRef, tts)
  const toc = useMemo(() => buildToc(content), [content])
  const showTitle = toc[0]?.depth !== 1 || toc[0].text.trim().toLocaleLowerCase() !== title.trim().toLocaleLowerCase()
  const positionKey = `khef-reading-position:${memoryId}`

  useEffect(() => {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ fontSize: settings.fontSize, width: settings.width }))
    } catch { /* Storage may be unavailable. */ }
  }, [settings.fontSize, settings.width])

  useEffect(() => {
    const previous = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      if (focusRef.current) {
        focusRef.current = false
        setSettings(current => ({ ...current, focus: false }))
      } else onCloseRef.current()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.body.style.overflow = previous
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [])

  useEffect(() => {
    const container = scrollRef.current
    if (!container || !html) return
    try {
      const saved = Number(localStorage.getItem(positionKey))
      if (Number.isFinite(saved) && saved > 0) container.scrollTop = saved
    } catch { /* Storage may be unavailable. */ }
    updatePosition()
  }, [memoryId, html])

  const updatePosition = () => {
    const container = scrollRef.current
    const article = articleRef.current
    if (!container || !article) return
    const scrollable = container.scrollHeight - container.clientHeight
    setProgress(scrollable > 0 ? Math.round(container.scrollTop / scrollable * 100) : 100)
    try { localStorage.setItem(positionKey, String(container.scrollTop)) } catch { /* Storage may be unavailable. */ }
    const headings = article.querySelectorAll<HTMLElement>('h1[id], h2[id], h3[id]')
    let current = ''
    const threshold = container.getBoundingClientRect().top + 48
    for (const heading of headings) {
      if (heading.getBoundingClientRect().top <= threshold) current = heading.id
      else break
    }
    setActiveHeading(current)
  }

  const jumpToHeading = (id: string) => {
    const container = scrollRef.current
    const heading = Array.from(articleRef.current?.querySelectorAll<HTMLElement>('[id]') ?? []).find(node => node.id === id)
    if (!container || !heading) return
    container.scrollTo({ top: container.scrollTop + heading.getBoundingClientRect().top - container.getBoundingClientRect().top - 24, behavior: 'smooth' })
    setActiveHeading(id)
  }

  return (
    <div class={clsx(styles.overlay, settings.focus && styles.focus)} role="dialog" aria-modal="true" aria-label="Reading mode" data-testid="memory-reading-mode">
      <div class={styles.progressTrack}><div class={styles.progressFill} style={{ width: `${progress}%` }} /></div>
      {!settings.focus && (
        <header class={styles.toolbar}>
          <div class={styles.identity}><BookOpen size={18} /><span title={title}>{title}</span></div>
          <div class={styles.controls}>
            {toc.length > 0 && <button type="button" class={styles.control} onClick={() => setShowOutline(value => !value)} aria-label={showOutline ? 'Hide outline' : 'Show outline'} title="Toggle outline"><ListTree size={17} /></button>}
            <div class={styles.audioControls} role="group" aria-label="Audio playback">
                <SpeechControls tts={tts} onRead={() => tts.speak(readingContentRef.current ? extractSpeechText(readingContentRef.current, true) : '', 'text')} inline showLanguage />
            </div>
            <div class={styles.controlGroup} role="group" aria-label="Text size">
              <button type="button" onClick={() => setSettings(value => ({ ...value, fontSize: Math.max(16, value.fontSize - 2) }))} disabled={settings.fontSize <= 16} aria-label="Decrease text size"><Minus size={15} /></button>
              <span>{settings.fontSize}px</span>
              <button type="button" onClick={() => setSettings(value => ({ ...value, fontSize: Math.min(22, value.fontSize + 2) }))} disabled={settings.fontSize >= 22} aria-label="Increase text size"><Plus size={15} /></button>
            </div>
            <div class={styles.widthControl}>
              <select class={styles.widthSelect} value={settings.width} onChange={event => setSettings(value => ({ ...value, width: (event.target as HTMLSelectElement).value as ReadingSettings['width'] }))} aria-label="Reading width">
                <option value="narrow">Narrow</option><option value="comfortable">Comfortable</option><option value="wide">Wide</option>
              </select>
              <ChevronDown class={styles.widthChevron} size={15} aria-hidden="true" />
            </div>
            <button type="button" class={styles.control} onClick={() => setSettings(value => ({ ...value, focus: true }))} title="Hide reading controls">Focus</button>
            <button type="button" class={styles.control} onClick={onClose} aria-label="Close reading mode" title="Close reading mode"><X size={18} /></button>
          </div>
        </header>
      )}
      {settings.focus && <button type="button" class={styles.exitFocus} onClick={() => setSettings(value => ({ ...value, focus: false }))}>Exit focus</button>}
      <div class={styles.layout}>
        {!settings.focus && showOutline && toc.length > 0 && (
          <nav class={styles.outline} aria-label="Reading outline">
            <div class={styles.outlineLabel}>On this page</div>
            {toc.map(item => <button key={item.id} type="button" class={clsx(styles.outlineItem, styles[`depth${item.depth}`], activeHeading === item.id && styles.outlineActive)} onClick={() => jumpToHeading(item.id)}>{item.text}</button>)}
          </nav>
        )}
        <main class={styles.scroller} ref={scrollRef} onScroll={updatePosition} data-testid="reading-scroll">
          <article ref={articleRef} class={clsx(styles.article, styles[settings.width], pageStyles.contentMarkdown, contentStyleClass)} style={{ fontSize: `${settings.fontSize}px` }}>
            {showTitle && <h1 class={styles.title}>{title}</h1>}
              <div ref={readingContentRef} dangerouslySetInnerHTML={{ __html: html }} onClick={event => {
                if (!tts.isSpeaking || !readingContentRef.current || (event.target as Element).closest('a,button,summary') || !window.getSelection()?.isCollapsed) return
                const target = (event.target as Element).closest('p,h1,h2,h3,h4,h5,h6,li,blockquote,tr,pre')
                if (!target) return
                const text = extractSpeechText(readingContentRef.current, true)
                const offset = speechStartForElement(readingContentRef.current, target, text, false)
                if (offset !== undefined) tts.speakFrom(text, target.textContent || '', 'text', offset)
              }} />
          </article>
          <div class={styles.endMarker}>End of memory</div>
        </main>
      </div>
      {!settings.focus && <div class={styles.progressLabel}>{progress}% read</div>}
    </div>
  )
}
