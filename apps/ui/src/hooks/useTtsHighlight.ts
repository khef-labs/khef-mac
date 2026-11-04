import { useEffect, useRef } from 'preact/hooks'
import type { RefObject } from 'preact'

const BLOCK_SELECTORS = 'p, h1, h2, h3, h4, h5, h6, li, blockquote, tr, pre'
const TTS_ATTR = 'data-tts-active'

interface Token { text: string; start: number; end: number }
interface TextBlock { el: Element; tokens: string[] }

function tokenize(text: string): Token[] {
  const tokens: Token[] = []
  for (const match of text.toLocaleLowerCase().matchAll(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu)) {
    tokens.push({ text: match[0], start: match.index, end: match.index + match[0].length })
  }
  return tokens
}

function collectBlocks(root: Element): TextBlock[] {
  return Array.from(root.querySelectorAll(BLOCK_SELECTORS))
    .map(el => {
      // Keep a parent list item's own text without duplicating its nested items.
      let text = el.textContent || ''
      if (el.querySelector(BLOCK_SELECTORS)) {
        const ownContent = el.cloneNode(true) as Element
        ownContent.querySelectorAll(BLOCK_SELECTORS).forEach(child => child.remove())
        text = ownContent.textContent || ''
      }
      return { el, tokens: tokenize(text).map(token => token.text) }
    })
    .filter(block => block.tokens.length > 0)
}

function containsPhrase(block: string[], phrase: string[]): boolean {
  if (phrase.length > block.length) return false
  for (let start = 0; start <= block.length - phrase.length; start++) {
    if (phrase.every((word, offset) => block[start + offset] === word)) return true
  }
  return false
}

/** Find the block for the current spoken word without moving backward. */
export function findSpokenBlock(blocks: TextBlock[], chunk: string, charIndex: number, fromIndex: number): number {
  const words = tokenize(chunk)
  if (!words.length) return -1
  const current = words.findIndex(word => word.end > charIndex)
  const wordIndex = current < 0 ? words.length - 1 : current

  const matchesBlock = (block: TextBlock): boolean => {
    // Short headings can match their whole text, while a two-word overlap
    // in a paragraph is too ambiguous.
    for (let length = 6; length >= 1; length--) {
      for (let before = Math.min(2, length - 1); before >= 0; before--) {
        const start = wordIndex - before
        if (start < 0 || start + length > words.length) continue
        if (length < 3 && block.tokens.length > 2) continue
        const phrase = words.slice(start, start + length).map(word => word.text)
        if (containsPhrase(block.tokens, phrase)) return true
      }
    }
    return false
  }

  // Keep the current block if it still matches, even when a repeated phrase
  // appears later. Only move forward once the current block stops matching.
  if (fromIndex >= 0 && blocks[fromIndex] && matchesBlock(blocks[fromIndex])) return fromIndex
  for (let index = Math.max(0, fromIndex + 1); index < blocks.length; index++) {
    if (matchesBlock(blocks[index])) return index
  }
  return -1
}

function needsScroll(el: Element, root: HTMLElement): boolean {
  const rect = el.getBoundingClientRect()
  const rootRect = root.getBoundingClientRect()
  const isRootScrollable = root.scrollHeight > root.clientHeight && /auto|scroll/.test(getComputedStyle(root).overflowY)
  const top = isRootScrollable ? rootRect.top : 0
  const bottom = isRootScrollable ? rootRect.bottom : window.innerHeight
  return rect.top < top + 48 || rect.bottom > bottom - 48
}

/** Highlights the rendered block corresponding to the current TTS word. */
export function useTtsHighlight(
  contentRef: RefObject<HTMLDivElement>,
  isSpeaking: boolean,
  currentChunkIndex: number,
  chunks: string[],
  spokenCharIndex: number
) {
  const prevElRef = useRef<Element | null>(null)
  const blocksRef = useRef<TextBlock[]>([])
  const blockIndexRef = useRef(-1)

  useEffect(() => {
    if (!isSpeaking || !contentRef.current) {
      blocksRef.current = []
      blockIndexRef.current = -1
      return
    }
    blocksRef.current = collectBlocks(contentRef.current)
    blockIndexRef.current = -1
  }, [contentRef, isSpeaking, chunks])

  useEffect(() => {
    if (!isSpeaking || currentChunkIndex < 0 || spokenCharIndex < 0) {
      prevElRef.current?.removeAttribute(TTS_ATTR)
      prevElRef.current = null
      return
    }
    const root = contentRef.current
    const chunk = chunks[currentChunkIndex]
    if (!root || !chunk) return
    if (!blocksRef.current.length || blocksRef.current.some(block => !block.el.isConnected)) {
      blocksRef.current = collectBlocks(root)
      blockIndexRef.current = -1
    }

    const index = findSpokenBlock(blocksRef.current, chunk, spokenCharIndex, blockIndexRef.current)
    if (index < 0) return // Hold the current block when the spoken text differs from Markdown.
    const target = blocksRef.current[index].el
    blockIndexRef.current = index
    if (target === prevElRef.current) return
    prevElRef.current?.removeAttribute(TTS_ATTR)
    target.setAttribute(TTS_ATTR, 'true')
    prevElRef.current = target
    if (needsScroll(target, root)) target.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  }, [isSpeaking, currentChunkIndex, chunks, spokenCharIndex])

  useEffect(() => () => prevElRef.current?.removeAttribute(TTS_ATTR), [])
}
