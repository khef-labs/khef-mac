/** Offsets are UTF-16 code units, matching SpeechSynthesisEvent and DOM Range. */
export interface SpeechWord { text: string; start: number; end: number }
export interface RenderedWord extends SpeechWord { range: Range; block: Element }
export type MappedSpeechWord = SpeechWord & { rendered: RenderedWord | undefined }
const BLOCK = 'p,h1,h2,h3,h4,h5,h6,li,blockquote,tr,td,th,pre,div,section'

export function speechWords(text: string): SpeechWord[] {
  if (typeof Intl.Segmenter === 'function') {
    return Array.from(new Intl.Segmenter(undefined, { granularity: 'word' }).segment(text))
      .filter(part => part.isWordLike)
      .map(part => ({ text: part.segment.toLocaleLowerCase(), start: part.index, end: part.index + part.segment.length }))
  }
  return Array.from(text.matchAll(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu), part =>
    ({ text: part[0].toLocaleLowerCase(), start: part.index, end: part.index + part[0].length }))
}

function renderedWords(root: Element, skipCode: boolean): RenderedWord[] {
  const pieces: Array<{ node: Text; start: number; end: number; block: Element }> = []
  const hidden = new WeakMap<Element, boolean>()
  const excluded = (el: Element): boolean => {
    if (hidden.has(el)) return hidden.get(el)!
    const style = getComputedStyle(el)
    const result = el.matches('script,style,button,input,select,textarea,nav,svg,[hidden],[inert],[aria-hidden="true"],[role="button"],[role="toolbar"]')
      || (skipCode && el.matches('pre'))
      || style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0'
      || (!!el.parentElement && el !== root && excluded(el.parentElement))
    hidden.set(el, result)
    return result
  }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT)
  let text = '', previousBlock: Element | null = null
  for (let entry = walker.nextNode(); entry; entry = walker.nextNode()) {
    if (entry.nodeType === Node.ELEMENT_NODE) {
      const el = entry as Element
      if (el.tagName === 'BR' && !excluded(el)) text += '\n'
      continue
    }
    const node = entry as Text
    const parent = node.parentElement
    if (!parent || excluded(parent)) continue
    const closed = parent.closest('details:not([open])')
    if (closed && !closed.querySelector('summary')?.contains(node)) continue
    const block = parent.closest(BLOCK) || root
    if (previousBlock && previousBlock !== block) text += '\n'
    const start = text.length
    text += node.data
    pieces.push({ node, start, end: text.length, block })
    previousBlock = block
  }
  const point = (offset: number) => {
    let lo = 0, hi = pieces.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (pieces[mid].end <= offset) lo = mid + 1
      else hi = mid
    }
    return pieces[lo]
  }
  return speechWords(text).flatMap(word => {
    const first = point(word.start), last = point(word.end - 1)
    if (!first || !last) return []
    const range = document.createRange()
    range.setStart(first.node, word.start - first.start)
    range.setEnd(last.node, word.end - last.start)
    return [{ ...word, range, block: first.block }]
  })
}

/** Align once per playback/view. Equal earliest/latest placements prove the
 * occurrence. Unique ordered phrases partition generated or omitted text.
 * Ambiguous words have no range, so callers retain a reliable block cue. */
export function mapSpeechRanges(root: Element, text: string, skipCode = false, originalText?: string): MappedSpeechWord[] {
  const source = speechWords(text), rendered = renderedWords(root, skipCode)
  const mapped: Array<RenderedWord | undefined> = new Array(source.length)
  const windows = root.querySelectorAll<HTMLElement>('[data-tts-source-start]')
  if (originalText !== undefined && windows.length) {
    // Search windows retain their exact raw-source coordinates. Align the full
    // source once, then place visible words by coordinates, never by a repeated
    // excerpt's vocabulary. Synthetic ellipses are outside these spans.
    const raw = document.createElement('div')
    raw.textContent = originalText
    const original = mapSpeechRanges(raw, text)
    for (const window of windows) {
      const start = Number(window.dataset.ttsSourceStart), end = Number(window.dataset.ttsSourceEnd)
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > originalText.length || start > end) continue
      const words = new Map(renderedWords(window, skipCode).map(word => [word.start, word]))
      original.forEach((word, index) => {
        const position = word.rendered
        if (!position || position.start < start || position.end > end) return
        const target = words.get(position.start - start)
        if (target && target.text === word.text && target.end === position.end - start) mapped[index] = target
      })
    }
    return source.map((word, index) => ({ ...word, rendered: mapped[index] }))
  }
  function align(a: number, b: number, x: number, y: number, depth = 0) {
    if (a >= b || x >= y || depth > 8) return
    const earliest: number[] = [], latest: number[] = []
    let cursor = x
    for (let i = a; i < b; i++) {
      while (cursor < y && rendered[cursor].text !== source[i].text) cursor++
      if (cursor === y) break
      earliest.push(cursor++)
    }
    if (earliest.length === b - a) {
      cursor = y - 1
      for (let i = b - 1; i >= a; i--) {
        while (cursor >= x && rendered[cursor].text !== source[i].text) cursor--
        latest[i - a] = cursor--
      }
      for (let i = a; i < b; i++) if (earliest[i - a] === latest[i - a]) mapped[i] = rendered[earliest[i - a]]
      return
    }
    for (const size of [3, 1]) {
      const occurrences = (words: SpeechWord[], start: number, end: number) => {
        const index = new Map<string, number>()
        for (let i = start; i <= end - size; i++) {
          const key = words.slice(i, i + size).map(word => word.text).join('\0')
          index.set(key, index.has(key) ? -1 : i)
        }
        return index
      }
      const left = occurrences(source, a, b), right = occurrences(rendered, x, y)
      let sa = a, da = x, count = 0
      for (const [key, i] of left) {
        const j = right.get(key)
        if (i < sa || j === undefined || j < da) continue
        align(sa, i, da, j, depth + 1)
        for (let k = 0; k < size; k++) mapped[i + k] = rendered[j + k]
        sa = i + size; da = j + size; count++
      }
      if (count) { align(sa, b, da, y, depth + 1); return }
    }
  }
  align(0, source.length, 0, rendered.length)
  return source.map((word, index) => ({ ...word, rendered: mapped[index] }))
}

export function speechStartForElement(root: Element, target: Element, text: string, skipCode = true): number | undefined {
  return mapSpeechRanges(root, text, skipCode).find(word => word.rendered && target.contains(word.rendered.range.startContainer))?.start
}

/** Start at the selected occurrence, including selections made backwards or
 * beginning inside a word. Never match another turn or an omitted URL/code. */
export function speechStartForRange(root: Element, selection: Range, text: string, words = mapSpeechRanges(root, text, true)): number | undefined {
  if (selection.collapsed || !root.contains(selection.startContainer) || !root.contains(selection.endContainer)) return undefined
  const start = selection.cloneRange(), end = selection.cloneRange()
  start.collapse(true); end.collapse(false)
  return words.find(word => {
    if (!word.rendered) return false
    const wordStart = word.rendered.range.cloneRange(), wordEnd = word.rendered.range.cloneRange()
    wordStart.collapse(true); wordEnd.collapse(false)
    return wordEnd.compareBoundaryPoints(Range.START_TO_START, start) > 0
      && wordStart.compareBoundaryPoints(Range.START_TO_START, end) < 0
  })?.start
}
