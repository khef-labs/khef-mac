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

    const scrollToElement = (el: HTMLElement, id?: string) => {
      tocClickActiveUntilRef.current = Date.now() + 1000
      el.scrollIntoView({ block: 'start', behavior: 'smooth' })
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
  }, [tocItems, contentRef, tocClickActiveUntilRef, setActiveHeadingId, memory?.id, contentSearchQuery])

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
