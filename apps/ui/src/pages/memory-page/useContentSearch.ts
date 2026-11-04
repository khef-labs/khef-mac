import { useState, useCallback, useRef } from 'preact/hooks'
import type { RefObject } from 'preact'
import { searchWithinMemory } from '../../lib/api'
import type { Memory, WithinMemorySearchHit, WithinMemorySearchResult, WithinMemorySearchSection } from '../../types'
import type { TocItem } from './lib'

interface UseContentSearchOptions {
  memory: Memory | null
  tocItems: TocItem[]
  contentRef: RefObject<HTMLDivElement>
  tocClickActiveUntilRef: { current: number }
  setActiveHeadingId: (id: string) => void
}

function normalizeHeadingText(value: string): string {
  return value
    .normalize('NFC')
    .replace(/\s+#+\s*$/g, '')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[`*_~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

export function useContentSearch({
  memory,
  tocItems,
  contentRef,
  tocClickActiveUntilRef,
  setActiveHeadingId,
}: UseContentSearchOptions) {
  const [isContentSearchOpen, setIsContentSearchOpen] = useState(false)
  const [contentSearchQuery, setContentSearchQuery] = useState('')
  const [contentSearchResults, setContentSearchResults] = useState<WithinMemorySearchResult | null>(null)
  const [isContentSearching, setIsContentSearching] = useState(false)
  const contentSearchInputRef = useRef<HTMLInputElement>(null)

  const handleContentSearch = useCallback(async (query: string) => {
    if (!query.trim() || !memory) {
      setContentSearchResults(null)
      return
    }
    setIsContentSearching(true)
    try {
      const results = await searchWithinMemory(memory.id, query.trim())
      setContentSearchResults(results)
    } catch {
      setContentSearchResults(null)
    } finally {
      setIsContentSearching(false)
    }
  }, [memory])

  const handleContentSearchKeyDown = useCallback((e: KeyboardEvent) => {
    if (e.key === 'Enter') {
      handleContentSearch(contentSearchQuery)
    } else if (e.key === 'Escape') {
      setIsContentSearchOpen(false)
      setContentSearchQuery('')
      setContentSearchResults(null)
    }
  }, [contentSearchQuery, handleContentSearch])

  const openContentSearch = useCallback(() => {
    setIsContentSearchOpen(true)
    setTimeout(() => contentSearchInputRef.current?.focus(), 50)
  }, [])

  const closeContentSearch = useCallback(() => {
    setIsContentSearchOpen(false)
    setContentSearchQuery('')
    setContentSearchResults(null)
  }, [])

  const scrollToSearchResult = useCallback((section: WithinMemorySearchSection, hit?: WithinMemorySearchHit) => {
    const container = contentRef.current
    if (!container) {
      console.warn('[content-search] no scroll target', {
        memoryId: memory?.id,
        heading: section.heading,
        start: section.start,
        end: section.end,
        query: contentSearchQuery,
        reason: 'missing-content-container',
      })
      return
    }

    const root = container.closest<HTMLElement>('[data-testid="memory-page--content-section"]') ?? container
    const headingSelector = 'h1, h2, h3, h4, h5, h6'
    const headings = Array.from(root.querySelectorAll<HTMLElement>(headingSelector))
    const normalizedHeading = normalizeHeadingText(section.heading)
    const normalizedQuery = normalizeHeadingText(contentSearchQuery)
    const targetOffset = hit?.match_start ?? section.start
    const shouldWarnFencedFallback =
      !!hit &&
      !normalizedHeading.includes(normalizedQuery) &&
      /```|~~~/.test(hit.excerpt)

    root.querySelectorAll<HTMLElement>('[data-memory-search-active="true"]').forEach((match) => {
      delete match.dataset.memorySearchActive
    })

    const normalizedMatchText = hit && memory
      ? memory.content.slice(hit.match_start, hit.match_end).trim().toLocaleLowerCase()
      : ''

    const findMarkedMatch = (anchor?: HTMLElement): HTMLElement | null => {
      if (hit?.source === 'semantic') return null
      const marks = Array.from(root.querySelectorAll<HTMLElement>('[data-memory-search-match="true"]'))
      if (marks.length === 0) return null

      let candidates = marks
      if (anchor?.matches(headingSelector)) {
        const anchorLevel = Number(anchor.tagName.slice(1))
        candidates = []
        let current: Element | null = anchor
        while (current) {
          if (current !== anchor && current.matches(headingSelector)) {
            const currentLevel = Number(current.tagName.slice(1))
            if (currentLevel <= anchorLevel) break
          }
          if (current.matches('[data-memory-search-match="true"]')) {
            candidates.push(current as HTMLElement)
          }
          candidates.push(...Array.from(
            current.querySelectorAll<HTMLElement>('[data-memory-search-match="true"]')
          ))
          current = current.nextElementSibling
        }
      }

      return candidates.find((mark) =>
        !normalizedMatchText || mark.textContent?.trim().toLocaleLowerCase() === normalizedMatchText
      ) ?? candidates[0] ?? null
    }

    const findSemanticPassage = (anchor?: HTMLElement): HTMLElement | null => {
      if (hit?.source !== 'semantic' || !hit.anchor_text) return null
      const normalized = (value: string) => value.replace(/\s+/g, ' ').trim().toLowerCase()
      const words = normalized(hit.anchor_text).split(' ').filter(Boolean)
      if (words.length < 3) return null
      const phrase = words.slice(0, 6).join(' ')
      const candidates = Array.from(container.querySelectorAll<HTMLElement>('p, li, blockquote, td, pre'))
        .filter((element) => normalized(element.textContent || '').includes(phrase))
      if (!anchor || candidates.length < 2) return candidates[0] ?? null
      const anchorTop = anchor.getBoundingClientRect().top
      return candidates.sort((a, b) =>
        Math.abs(a.getBoundingClientRect().top - anchorTop)
        - Math.abs(b.getBoundingClientRect().top - anchorTop))[0] ?? null
    }

    const scrollToElement = (el: HTMLElement, id?: string) => {
      tocClickActiveUntilRef.current = Date.now() + 1000
      const markedMatch = findMarkedMatch(el)
      const semanticPassage = findSemanticPassage(el)
      const scrollTarget = markedMatch ?? semanticPassage ?? el
      if (container.contains(scrollTarget) && container.scrollHeight > container.clientHeight) {
        const targetTop = scrollTarget.getBoundingClientRect().top
          - container.getBoundingClientRect().top
          + container.scrollTop
          - 24
        container.scrollTo({ top: targetTop, behavior: 'smooth' })
      } else {
        scrollTarget.scrollIntoView({ block: markedMatch ? 'center' : 'start', behavior: 'smooth' })
      }
      if (markedMatch) markedMatch.dataset.memorySearchActive = 'true'
      const activeId = id || el.id
      if (activeId) setActiveHeadingId(activeId)
    }

    const elementForTocItem = (item: TocItem): HTMLElement | null =>
      container.querySelector<HTMLElement>(`#${CSS.escape(item.id)}`) ??
      root.querySelector<HTMLElement>(`#${CSS.escape(item.id)}`)

    const tocByOffset = tocItems.find((item) => item.start === section.start)
    if (tocByOffset) {
      const el = elementForTocItem(tocByOffset)
      if (el) {
        if (shouldWarnFencedFallback) {
          console.warn('[content-search] no scroll target', {
            memoryId: memory?.id,
            heading: section.heading,
            start: section.start,
            end: section.end,
            query: contentSearchQuery,
            fallback: 'fenced-hit-parent-heading',
          })
        }
        scrollToElement(el, tocByOffset.id)
        return
      }
    }

    const tocByText = tocItems.find((item) =>
      item.depth === section.level && normalizeHeadingText(item.text) === normalizedHeading
    )
    if (tocByText) {
      const el = elementForTocItem(tocByText)
      if (el) {
        scrollToElement(el, tocByText.id)
        return
      }
    }

    for (const heading of headings) {
      if (normalizeHeadingText(heading.textContent || '') === normalizedHeading) {
        scrollToElement(heading)
        return
      }
    }

    const nearestToc = tocItems
      .filter((item) => typeof item.start === 'number' && item.start <= targetOffset)
      .sort((a, b) => (b.start ?? 0) - (a.start ?? 0))[0]
    if (nearestToc) {
      const el = elementForTocItem(nearestToc)
      if (el) {
        console.warn('[content-search] no scroll target', {
          memoryId: memory?.id,
          heading: section.heading,
          start: section.start,
          end: section.end,
          query: contentSearchQuery,
          fallback: 'nearest-heading',
        })
        scrollToElement(el, nearestToc.id)
        return
      }
    }

    const firstHeading = headings[0]
    if (firstHeading) {
      console.warn('[content-search] no scroll target', {
        memoryId: memory?.id,
        heading: section.heading,
        start: section.start,
        end: section.end,
        query: contentSearchQuery,
      })
      scrollToElement(firstHeading)
      return
    }

    const markedMatch = findMarkedMatch()
    if (markedMatch) {
      scrollToElement(markedMatch)
      return
    }

    console.warn('[content-search] no scroll target', {
      memoryId: memory?.id,
      heading: section.heading,
      start: section.start,
      end: section.end,
      query: contentSearchQuery,
    })

    if (container.scrollHeight > container.clientHeight) {
      container.scrollTo({ top: 0, behavior: 'smooth' })
    } else {
      container.scrollIntoView({ block: 'start', behavior: 'smooth' })
    }
  }, [tocItems, contentRef, tocClickActiveUntilRef, setActiveHeadingId, memory, contentSearchQuery])

  return {
    isContentSearchOpen,
    contentSearchQuery,
    contentSearchResults,
    isContentSearching,
    contentSearchInputRef,
    setContentSearchQuery,
    handleContentSearch,
    handleContentSearchKeyDown,
    openContentSearch,
    closeContentSearch,
    scrollToSearchResult,
  }
}
