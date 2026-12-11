import { useState, useEffect, useCallback, useRef } from 'preact/hooks'
import clsx from 'clsx'
import type { DiagramTheme } from '../../lib/exportPreferences'
import { CanvasViewer } from '../../components/canvas/CanvasViewer'
import { CANVAS_TYPES, MERMAID_WRAPPER_CLASS } from './lib'
import { splitSlideReveals } from './slideshowReveals'
import styles from '../MemoryPage.module.css'

interface Slide {
  id: string
  type: string
  sourceType?: string
  content: string
  position: { current: number; total: number } | null
  startAtEnd: boolean
}

interface Props {
  requestedId: string
  memoryId: string
  memoryType: string
  sourceType?: string
  content: string
  renderFragment: (markdown: string) => Promise<string>
  navPosition: { current: number; total: number } | null
  startAtEnd: boolean
  onClose: () => void
  onNext: () => void
  onPrev: () => void
  onDiagramClick: (svgHtml: string, theme: DiagramTheme | null) => void
}

interface SlidePaneProps {
  slide: Slide
  active: boolean
  stepCommand: { id: number; targetId: string; direction: 'next' | 'prev' } | null
  renderFragment: Props['renderFragment']
  onReady: (id: string) => void
  onBoundary: (id: string, direction: 'next' | 'prev' | 'close') => void
  onDiagramClick: Props['onDiagramClick']
}

function SlidePane({ slide, active, stepCommand, renderFragment, onReady, onBoundary, onDiagramClick }: SlidePaneProps) {
  const isCanvas = CANVAS_TYPES.has(slide.type)
  const [fragments, setFragments] = useState<string[] | null>(null)
  const [visible, setVisible] = useState(0)
  const lastCommand = useRef<number | null>(null)
  const readyRef = useRef(onReady)
  const boundaryRef = useRef(onBoundary)
  readyRef.current = onReady
  boundaryRef.current = onBoundary

  useEffect(() => {
    if (isCanvas) return
    let mounted = true
    Promise.all(splitSlideReveals(slide.content).map(renderFragment))
      .catch(() => ['<p>Unable to render this slide.</p>'])
      .then(html => {
        if (!mounted) return
        setFragments(html)
        setVisible(slide.startAtEnd ? html.length - 1 : 0)
        requestAnimationFrame(() => requestAnimationFrame(() => {
          if (mounted) readyRef.current(slide.id)
        }))
      })
    return () => { mounted = false }
  }, [slide.id, slide.content, isCanvas])

  useEffect(() => {
    if (isCanvas || !active || !stepCommand || stepCommand.targetId !== slide.id || !fragments || lastCommand.current === stepCommand.id) return
    lastCommand.current = stepCommand.id
    if (stepCommand.direction === 'next') {
      if (visible < fragments.length - 1) setVisible(visible + 1)
      else boundaryRef.current(slide.id, 'next')
    } else if (visible > 0) setVisible(visible - 1)
    else boundaryRef.current(slide.id, 'prev')
  }, [stepCommand?.id, active, fragments, visible])

  const handleContentClick = useCallback((event: MouseEvent) => {
    let node = event.target as Element | null
    while (node) {
      if (node instanceof HTMLElement && node.classList.contains(MERMAID_WRAPPER_CLASS)) {
        const svg = node.querySelector('svg')
        if (svg) onDiagramClick(svg.outerHTML, node.getAttribute('data-theme') as DiagramTheme | null)
        return
      }
      node = node.parentElement
    }
  }, [onDiagramClick])

  return isCanvas ? (
    <CanvasViewer
      content={slide.content}
      sourceType={slide.sourceType}
      presentation
      presentationActive={active}
      startRevealed={slide.startAtEnd}
      stepCommand={active && stepCommand?.targetId === slide.id ? stepCommand : null}
      onPresentationReady={() => readyRef.current(slide.id)}
      onPresentationNavigate={direction => boundaryRef.current(slide.id, direction)}
    />
  ) : (
    <div class={clsx(styles.slideshowContent, styles.contentMarkdown)} onClick={handleContentClick}>
      {fragments?.slice(0, visible + 1).map((html, index) => (
        <div key={`${slide.id}-${index}`} class={styles.slideshowFragment} dangerouslySetInnerHTML={{ __html: html }} />
      ))}
    </div>
  )
}

export function MemorySlideshowOverlay({
  requestedId, memoryId, memoryType, sourceType, content, renderFragment, navPosition, startAtEnd,
  onClose, onNext, onPrev, onDiagramClick,
}: Props) {
  const [slides, setSlides] = useState<Slide[]>([{
    id: memoryId, type: memoryType, sourceType, content, position: navPosition, startAtEnd,
  }])
  const [activeId, setActiveId] = useState(memoryId)
  const [stepCommand, setStepCommand] = useState<{ id: number; targetId: string; direction: 'next' | 'prev' } | null>(null)
  const outgoingTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const activeSlide = slides.find(slide => slide.id === activeId) ?? slides[0]
  const pending = requestedId !== activeId || slides.some(slide => slide.id !== activeId)

  useEffect(() => {
    const body = document.body
    const prevOverflow = body.style.overflow
    body.style.overflow = 'hidden'
    return () => { body.style.overflow = prevOverflow }
  }, [])

  useEffect(() => {
    if (memoryId === activeId || slides.some(slide => slide.id === memoryId)) return
    setSlides(previous => [...previous, {
      id: memoryId, type: memoryType, sourceType, content, position: navPosition, startAtEnd,
    }])
  }, [memoryId, memoryType, sourceType, content, navPosition, startAtEnd, activeId, slides])

  useEffect(() => () => {
    if (outgoingTimer.current) clearTimeout(outgoingTimer.current)
  }, [])

  const handleReady = useCallback((id: string) => {
    if (id === activeId) return
    setActiveId(id)
    setStepCommand(null)
    if (outgoingTimer.current) clearTimeout(outgoingTimer.current)
    outgoingTimer.current = setTimeout(() => {
      setSlides(previous => previous.filter(slide => slide.id === id))
      outgoingTimer.current = null
    }, 500)
  }, [activeId])

  const handleBoundary = useCallback((id: string, direction: 'next' | 'prev' | 'close') => {
    if (id !== activeId || pending) return
    if (direction === 'next') onNext()
    else if (direction === 'prev') onPrev()
    else onClose()
  }, [activeId, pending, onNext, onPrev, onClose])

  const step = useCallback((direction: 'next' | 'prev') => {
    if (pending) return
    setStepCommand(previous => ({ id: (previous?.id ?? 0) + 1, targetId: activeId, direction }))
  }, [activeId, pending])
  const stepRef = useRef(step)
  const closeRef = useRef(onClose)
  stepRef.current = step
  closeRef.current = onClose

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return
      const target = event.target as HTMLElement | null
      if (target && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))) return
      if (event.key === 'ArrowRight' || event.key === 'PageDown' || event.key === ' ') {
        event.preventDefault()
        stepRef.current('next')
      } else if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
        event.preventDefault()
        stepRef.current('prev')
      } else if (event.key === 'Escape' || event.key.toLowerCase() === 'q') {
        event.preventDefault()
        closeRef.current()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [])

  const displayedPosition = requestedId === activeId ? navPosition ?? activeSlide?.position : activeSlide?.position
    return (
    <div class={styles.slideshowOverlay} role="dialog" aria-label="Slideshow" onClick={onClose}>
        <div class={styles.slideshowSurface} onClick={event => event.stopPropagation()}>
          {slides.map(slide => (
          <div key={slide.id} class={clsx(
            styles.slideshowPane,
            slide.id === activeId ? styles.slideshowPaneActive : pending && slide.id !== memoryId && styles.slideshowPaneOutgoing,
              !CANVAS_TYPES.has(slide.type) && styles.slideshowMarkdownPane,
              slide.id === activeId && slide.id === memoryId && slides.some(other => other.id !== slide.id && CANVAS_TYPES.has(other.type) !== CANVAS_TYPES.has(slide.type)) && styles.slideshowPaneCrossfade,
          )}>
            <SlidePane
              slide={slide}
              active={slide.id === activeId}
              stepCommand={stepCommand}
              renderFragment={renderFragment}
              onReady={handleReady}
              onBoundary={handleBoundary}
              onDiagramClick={onDiagramClick}
            />
          </div>
        ))}
      </div>
      <div class={styles.slideshowControls} onClick={event => event.stopPropagation()}>
        <button type="button" onClick={() => step('prev')} aria-label="Previous step or slide">←</button>
        <span>{displayedPosition ? `${displayedPosition.current}/${displayedPosition.total}` : 'Slide'}</span>
        <button type="button" onClick={() => step('next')} aria-label="Next step or slide">→</button>
        <button type="button" onClick={onClose} aria-label="Close slideshow">✕</button>
      </div>
    </div>
  )
}
