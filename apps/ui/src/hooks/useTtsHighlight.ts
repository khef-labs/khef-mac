import { useLayoutEffect, useRef } from 'preact/hooks'
import type { RefObject } from 'preact'
import type { UseSpeechSynthesisReturn } from './useSpeechSynthesis'
import { mapSpeechRanges } from '../lib/speech-ranges'
import '../styles/tts.css'

const NAME = 'khef-tts-word'
type HighlightRegistry = Map<string, object>
function registry() { return (CSS as unknown as { highlights?: HighlightRegistry }).highlights }

/** Scroll only the closest reading viewport, by the active line's overflow. */
function follow(range: Range, root: HTMLElement) {
  const rect = range.getClientRects()[0]
  if (!rect) return
  let scroller: HTMLElement | null = root
  while (scroller && !(scroller.scrollHeight > scroller.clientHeight && /auto|scroll/.test(getComputedStyle(scroller).overflowY))) scroller = scroller.parentElement
  const viewport = scroller?.getBoundingClientRect()
  const top = Math.max(0, viewport?.top || 0) + 24
  const bottom = Math.min(innerHeight, viewport?.bottom ?? innerHeight) - 24
  const delta = rect.top < top ? rect.top - top : rect.bottom > bottom ? rect.bottom - bottom : 0
  if (!delta) return
  const behavior = matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'
  if (scroller) scroller.scrollBy({ top: delta, behavior })
  else window.scrollBy({ top: delta, behavior })
}

export function useTtsHighlight(
  contentRef: RefObject<HTMLElement>, tts: UseSpeechSynthesisReturn, enabled = true, scope?: string,
) {
  const latest = useRef(tts)
  latest.current = tts
  const refresh = useRef<() => void>(() => {})
  useLayoutEffect(() => {
    const container = contentRef.current
    if (!enabled || !tts.isSpeaking || !tts.playback || !container) return
    let root: HTMLElement | null = null
    let words: ReturnType<typeof mapSpeechRanges> = []
    let block: Element | null = null
    let ownHighlight: object | null = null
    const clear = () => {
      block?.removeAttribute('data-tts-active')
      block?.removeAttribute('data-tts-word-active')
      block = null
      if (ownHighlight && registry()?.get(NAME) === ownHighlight) registry()?.delete(NAME)
      ownHighlight = null
    }
    const bind = () => {
      clear()
      root = scope ? container.querySelector<HTMLElement>(scope) : container
      words = root ? mapSpeechRanges(root, tts.playback!.text, tts.playback!.format === 'markdown', tts.playback!.originalText) : []
    }
    const update = () => {
      const state = latest.current
      if (!root?.isConnected || !state.isSpeaking || state.currentChunkIndex < 0) { clear(); return }
      const start = state.playback?.starts[state.currentChunkIndex]
      if (start === undefined || start < 0) { clear(); return }
      const offset = start + Math.max(0, state.spokenCharIndex)
      let lo = 0, hi = words.length
      while (lo < hi) { const mid = (lo + hi) >>> 1; if (words[mid].end <= offset) lo = mid + 1; else hi = mid }
      const word = words[lo]
      const target = word?.rendered
      const reliable = target?.range.startContainer.isConnected ? target : undefined
      const nextBlock = reliable?.block || block || root
      clear()
      block = nextBlock
      block.setAttribute('data-tts-active', 'true')
      const Highlight = (window as unknown as { Highlight?: new (...ranges: Range[]) => object }).Highlight
      if (state.spokenCharIndex >= 0 && word && word.start <= offset && reliable && Highlight && registry()) {
        ownHighlight = new Highlight(reliable.range)
        registry()!.set(NAME, ownHighlight)
        block.setAttribute('data-tts-word-active', 'true')
      }
      if (!state.isPaused && reliable) follow(reliable.range, root)
    }
    bind(); update(); refresh.current = update
    const observer = new MutationObserver(() => { bind(); update() })
    observer.observe(container, { childList: true, subtree: true, characterData: true, attributes: true,
      attributeFilter: ['data-tts-source-start', 'data-tts-source-end', 'data-tts-segment'] })
    return () => { observer.disconnect(); clear(); refresh.current = () => {} }
  }, [contentRef, enabled, tts.isSpeaking, tts.playback, scope])
  useLayoutEffect(() => refresh.current(), [tts.currentChunkIndex, tts.spokenCharIndex, tts.isPaused])
}
