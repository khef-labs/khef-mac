import { test, expect } from '@playwright/test'
import { expectNoVisibleErrors, resolveApiBase, retryOn429 } from './utils/test-helpers'

// Drives the in-memory "find" feature on MemoryPage (Cmd+F → search bar →
// results panel → click a result → scroll content into view).
//
// Regression target: clicking a search result must scroll the matching section
// heading into the viewport. Previously the click was a no-op for results
// whose heading text didn't exactly match a TocItem and whose DOM heading
// lived outside the contentRef container.

test.describe('Memory in-content search (Cmd+F find)', () => {
  test.describe.configure({ mode: 'serial' })

  const TEST_PROJECT_HANDLE = 'ui-content-search-project'
  const TEST_PROJECT_NAME = 'UI Content Search Project'
  const TEST_MEMORY_HANDLE = 'ui-content-search-memory'
  const TEST_MEMORY_TITLE = 'UI Content Search Memory'

  // The content has many sections so that the matched heading sits well
  // below the fold and a real scroll is required to bring it into view.
  // The unique token "zorblax" only appears in one section's body.
  const FILLER_PARAGRAPH = Array(40).fill('Filler paragraph to push later sections below the fold.').join(' ')
  const TEST_MEMORY_CONTENT = [
    '## Intro',
    FILLER_PARAGRAPH,
    '',
    '## Middle Section',
    FILLER_PARAGRAPH,
    '',
    '## Target Section With Zorblax Token',
    'This paragraph contains the unique zorblax token we will search for.',
    FILLER_PARAGRAPH,
    '',
    '## Trailing Section',
    FILLER_PARAGRAPH,
  ].join('\n')

  let apiBase = ''
  let testProjectId = ''
  let testMemoryId = ''

  test.beforeAll(async ({ request }) => {
    apiBase = await resolveApiBase(request)

    // Tear down any leftover project from a prior run.
    const projectsRes = await retryOn429(() => request.get(`${apiBase}/projects`))
    const projectsData = await projectsRes.json().catch(() => null)
    const projects = projectsData?.projects || projectsData?.items || []
    const existing = projects.find((p: any) => p.handle === TEST_PROJECT_HANDLE)
    if (existing?.id) {
      await retryOn429(() => request.delete(`${apiBase}/projects/${existing.id}`))
    }

    const projectRes = await retryOn429(() =>
      request.post(`${apiBase}/projects`, {
        data: { handle: TEST_PROJECT_HANDLE, name: TEST_PROJECT_NAME },
      })
    )
    const projectJson = await projectRes.json().catch(() => null)
    const project = projectJson?.project || projectJson
    if (!projectRes.ok() || !project?.id) {
      throw new Error(`Failed to create project: ${projectRes.status()}`)
    }
    testProjectId = project.id

    const memoryRes = await retryOn429(() =>
      request.post(`${apiBase}/projects/${testProjectId}/memories`, {
        data: {
          handle: TEST_MEMORY_HANDLE,
          title: TEST_MEMORY_TITLE,
          type: 'assistant-note',
          content: TEST_MEMORY_CONTENT,
        },
      })
    )
    const memoryJson = await memoryRes.json().catch(() => null)
    const memory = memoryJson?.memory || memoryJson
    if (!memoryRes.ok() || !memory?.id) {
      throw new Error(`Failed to create memory: ${memoryRes.status()}`)
    }
    testMemoryId = memory.id
  })

  test.afterAll(async ({ request }) => {
    if (testProjectId) {
      await retryOn429(() => request.delete(`${apiBase}/projects/${testProjectId}`))
    }
  })

  test('clicking a search result scrolls the matching section into view', async ({ page }) => {
    await page.goto(`/memories/${testMemoryId}`)

    // Wait for the content section to render. We don't use networkidle here
    // because the memory page may keep long-lived connections open (SSE /
    // polling) which makes networkidle never resolve.
    await expect(page.locator('[data-testid="memory-page--content-section"]')).toBeVisible({
      timeout: 15000,
    })
    // Wait for the rendered markdown so the headings exist in the DOM.
    await expect(
      page.locator('h2', { hasText: 'Target Section With Zorblax Token' })
    ).toBeVisible({ timeout: 10000 })

    // Cmd+F opens the in-memory search bar (Ctrl on Linux).
    const isMac = process.platform === 'darwin'
    await page.keyboard.press(isMac ? 'Meta+f' : 'Control+f')

    const searchInput = page.locator('input[placeholder="Search within this memory..."]')
    await expect(searchInput).toBeVisible()
    await expect(searchInput).toBeFocused()

    await searchInput.fill('zorblax')
    await searchInput.press('Enter')

    // Results panel renders one section button per matched section.
    const sectionButton = page
      .locator('[class*="contentSearchSectionHeading"]')
      .filter({ hasText: 'Target Section With Zorblax Token' })
    await expect(sectionButton).toBeVisible()

    // The search panel should stay in place while only the content pane moves.
    const targetHeading = page
      .locator('h2', { hasText: 'Target Section With Zorblax Token' })
      .first()
    await expect(targetHeading).toHaveCount(1)

    const beforeScrollY = await page.evaluate(() => window.scrollY)
    const beforeBox = await targetHeading.boundingBox()
    const content = page.locator('[data-testid="memory-page--content"]')
    const beforeContentScroll = await content.evaluate((el) => el.scrollTop)

    await sectionButton.click()

    // Allow smooth-scroll to settle.
    await page.waitForTimeout(600)

    const afterScrollY = await page.evaluate(() => window.scrollY)
    const afterBox = await targetHeading.boundingBox()
    const afterContentScroll = await content.evaluate((el) => el.scrollTop)
    const viewportHeight = page.viewportSize()?.height ?? 800

    const headingMoved =
      beforeBox && afterBox ? Math.abs(afterBox.y - beforeBox.y) > 50 : false

    expect(afterScrollY).toBe(beforeScrollY)
    expect(afterContentScroll).toBeGreaterThan(beforeContentScroll)
    expect(headingMoved).toBeTruthy()
    await expect(searchInput).toBeInViewport()
    await expect(sectionButton).toBeInViewport()

    if (afterBox) {
      expect(afterBox.y).toBeGreaterThanOrEqual(0)
      expect(afterBox.y).toBeLessThan(viewportHeight)
    }

    await expectNoVisibleErrors(page)
  })

  test('clicking a hit excerpt scrolls the same section into view', async ({ page }) => {
    await page.goto(`/memories/${testMemoryId}`)
    await expect(page.locator('[data-testid="memory-page--content-section"]')).toBeVisible({
      timeout: 15000,
    })
    await expect(
      page.locator('h2', { hasText: 'Target Section With Zorblax Token' })
    ).toBeVisible({ timeout: 10000 })

    const isMac = process.platform === 'darwin'
    await page.keyboard.press(isMac ? 'Meta+f' : 'Control+f')

    const searchInput = page.locator('input[placeholder="Search within this memory..."]')
    await searchInput.fill('zorblax')
    await searchInput.press('Enter')

    const hitButton = page.locator('[class*="contentSearchHit"]').first()
    await expect(hitButton).toBeVisible()

    const targetHeading = page
      .locator('h2', { hasText: 'Target Section With Zorblax Token' })
      .first()
    const beforeBox = await targetHeading.boundingBox()
    const beforeScrollY = await page.evaluate(() => window.scrollY)
    const content = page.locator('[data-testid="memory-page--content"]')
    const beforeContentScroll = await content.evaluate((el) => el.scrollTop)

    await hitButton.click()
    await page.waitForTimeout(600)

    const afterBox = await targetHeading.boundingBox()
    const afterScrollY = await page.evaluate(() => window.scrollY)
    const afterContentScroll = await content.evaluate((el) => el.scrollTop)
    const viewportHeight = page.viewportSize()?.height ?? 800

    const headingMoved =
      beforeBox && afterBox ? Math.abs(afterBox.y - beforeBox.y) > 50 : false
    expect(afterScrollY).toBe(beforeScrollY)
    expect(afterContentScroll).toBeGreaterThan(beforeContentScroll)
    expect(headingMoved).toBeTruthy()
    await expect(searchInput).toBeInViewport()
    await expect(hitButton).toBeInViewport()
    if (afterBox) {
      expect(afterBox.y).toBeGreaterThanOrEqual(0)
      expect(afterBox.y).toBeLessThan(viewportHeight)
    }

    const activeMatch = page.locator(
      'mark[data-memory-search-match="true"][data-memory-search-active="true"]'
    )
    await expect(activeMatch).toHaveCount(1)
    await expect(activeMatch).toHaveText(/zorblax/i)
    await expect(activeMatch).toBeInViewport()

    const highlightedBackground = await activeMatch.evaluate(
      (element) => getComputedStyle(element).backgroundColor
    )
    expect(highlightedBackground).not.toBe('rgba(0, 0, 0, 0)')

    await expectNoVisibleErrors(page)
  })

  test('keeps a multi-section results panel visible while jumping to a later match', async ({ page }) => {
    await page.goto(`/memories/${testMemoryId}`)
    await expect(page.locator('h2', { hasText: 'Trailing Section' })).toBeVisible()
    await page.locator('button[title="Hide table of contents"]').click()

    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+f' : 'Control+f')
    const searchInput = page.locator('input[placeholder="Search within this memory..."]')
    await searchInput.fill('filler')
    await searchInput.press('Enter')

    const results = page.locator('[class*="contentSearchResults"]')
    const trailingResult = results.locator('[class*="contentSearchSectionHeading"]')
      .filter({ hasText: 'Trailing Section' })
    await expect(trailingResult).toBeVisible()

    const windowY = await page.evaluate(() => window.scrollY)
    await trailingResult.click()
    await page.waitForTimeout(600)

    expect(await page.evaluate(() => window.scrollY)).toBe(windowY)
    await expect(searchInput).toBeInViewport()
    await expect(results).toBeInViewport()
    await expect(trailingResult).toBeInViewport()
    await expect(page.locator('h2', { hasText: 'Trailing Section' })).toBeInViewport()
    await expectNoVisibleErrors(page)
  })

  test('labels semantic and keyword passages and navigates a semantic result', async ({ page }) => {
    const semanticStart = TEST_MEMORY_CONTENT.indexOf('This paragraph contains the unique zorblax token')
    const keywordStart = TEST_MEMORY_CONTENT.indexOf('Filler paragraph')
    const targetSectionStart = TEST_MEMORY_CONTENT.indexOf('## Target Section With Zorblax Token')
    const trailingSectionStart = TEST_MEMORY_CONTENT.indexOf('## Trailing Section')

    await page.route('**/api/memories/*/search?**', async (route) => {
      expect(route.request().url()).toContain('mode=hybrid')
      await route.fulfill({ json: {
        memory_id: testMemoryId,
        title: TEST_MEMORY_TITLE,
        query: 'where is the unusual token',
        match_count: 2,
        keyword_count: 1,
        semantic_count: 1,
        semantic_status: 'ready',
        sections: [
          {
            heading: 'Target Section With Zorblax Token',
            level: 2,
            start: targetSectionStart,
            end: trailingSectionStart,
            hits: [{
              source: 'semantic',
              excerpt: 'This paragraph contains the unique zorblax token we will search for.',
              anchor_text: 'This paragraph contains the unique zorblax token we will search for.',
              match_start: semanticStart,
              match_end: semanticStart + 68,
              score: 0.78,
            }],
          },
          {
            heading: 'Intro',
            level: 2,
            start: 0,
            end: TEST_MEMORY_CONTENT.indexOf('## Middle Section'),
            hits: [{ source: 'keyword', excerpt: '**Filler** paragraph', match_start: keywordStart, match_end: keywordStart + 6 }],
          },
        ],
      } })
    })

    await page.goto(`/memories/${testMemoryId}`)
    await expect(page.locator('h2', { hasText: 'Target Section With Zorblax Token' })).toBeVisible()
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+f' : 'Control+f')
    const searchInput = page.locator('input[placeholder="Search within this memory..."]')
    await searchInput.fill('where is the unusual token')
    await searchInput.press('Enter')

    const semanticHit = page.locator('[class*="contentSearchHitSemantic"]')
    await expect(semanticHit).toContainText('Semantic')
    await expect(page.locator('[class*="contentSearchHit"]').filter({ hasText: 'Keyword' })).toHaveCount(1)
    await expect(page.locator('[class*="contentSearchCount"]')).toContainText('1 keyword · 1 semantic')
    const windowY = await page.evaluate(() => window.scrollY)
    await semanticHit.click()
    await page.waitForTimeout(600)

    expect(await page.evaluate(() => window.scrollY)).toBe(windowY)
    await expect(semanticHit).toBeInViewport()
    await expect(searchInput).toBeInViewport()
    await expect(page.locator('p', { hasText: 'This paragraph contains the unique zorblax token' })).toBeInViewport()
    await expectNoVisibleErrors(page)
  })

  test('does not present an older keyword-only API response as zero semantic matches', async ({ page }) => {
    const start = TEST_MEMORY_CONTENT.indexOf('zorblax token we will search for')
    await page.route('**/api/memories/*/search?**', async (route) => {
      await route.fulfill({ json: {
        memory_id: testMemoryId,
        title: TEST_MEMORY_TITLE,
        query: 'zorblax',
        match_count: 1,
        sections: [{
          heading: 'Target Section With Zorblax Token',
          level: 2,
          start: TEST_MEMORY_CONTENT.indexOf('## Target Section With Zorblax Token'),
          end: TEST_MEMORY_CONTENT.indexOf('## Trailing Section'),
          hits: [{ excerpt: '**zorblax** token we will search for', match_start: start, match_end: start + 7 }],
        }],
      } })
    })

    await page.goto(`/memories/${testMemoryId}`)
    await expect(page.locator('h2', { hasText: 'Target Section With Zorblax Token' })).toBeVisible()
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+f' : 'Control+f')
    const searchInput = page.locator('input[placeholder="Search within this memory..."]')
    await searchInput.fill('zorblax')
    await searchInput.press('Enter')

    await expect(page.locator('[class*="contentSearchCount"]')).toHaveText('1 keyword')
    await expect(page.getByText('Semantic search is not available from this server yet. Keyword results are shown.')).toBeVisible()
    await expect(page.locator('[class*="contentSearchHit"]').first()).toContainText('Keyword')
    await expectNoVisibleErrors(page)
  })
})

// =============================================================================
// Failure-mode suite — drives the seeded `find-in-memory-fixture` memory in the
// khef project. Each test targets one specific failure mode of
// `scrollToSearchResult` (see ticket 019e5a94-e0fe-7268-b47b-b46c0ca57122).
//
// These are intentionally RED until the offset-first fix lands. They:
//   1. Confirm no silent no-ops (clicking a result MUST move the page or move
//      the heading, OR emit `[content-search] no scroll target` on misses).
//   2. Disambiguate duplicate headings via section.start (not text).
//   3. Resolve headings even when raw markdown ≠ rendered text (inline code,
//      emphasis, closing ATX).
//   4. Resolve h4-h6 headings even though buildToc skips them.
//   5. Fall back gracefully when the matched "section" lives inside fenced
//      code (no rendered DOM heading exists).
// =============================================================================

test.describe('Memory in-content search — failure modes (fixture)', () => {
  // Each failure-mode test is independent — don't fail-fast as a group. The
  // fixture memory is read-only, so parallel/non-serial runs are safe.

  const FIXTURE_PROJECT = 'khef'
  const FIXTURE_HANDLE = 'find-in-memory-fixture'

  let apiBase = ''
  let fixtureMemoryId = ''

  test.beforeAll(async ({ request }) => {
    apiBase = await resolveApiBase(request)

    // The memories listing endpoint requires a project UUID — handles are
    // not accepted in the project_id query param. Resolve the handle first.
    const projRes = await retryOn429(() =>
      request.get(`${apiBase}/projects?handle=${encodeURIComponent(FIXTURE_PROJECT)}`)
    )
    const projData = await projRes.json().catch(() => null)
    const projects = projData?.projects || projData?.items || []
    const project = projects.find((p: any) => p.handle === FIXTURE_PROJECT)
    if (!project?.id) {
      throw new Error(
        `Could not resolve project '${FIXTURE_PROJECT}' to a UUID — does it exist on this backend?`
      )
    }

    const res = await retryOn429(() =>
      request.get(
        `${apiBase}/memories?project_id=${project.id}&handle=${encodeURIComponent(FIXTURE_HANDLE)}`
      )
    )
    const data = await res.json().catch(() => null)
    const memories =
      data?.memories || data?.items || data?.data?.memories || []
    const fixture = memories.find((m: any) => m.handle === FIXTURE_HANDLE)
    if (!fixture?.id) {
      throw new Error(
        `Fixture memory '${FIXTURE_HANDLE}' not found in project '${FIXTURE_PROJECT}'. ` +
          `Create it before running these tests (see ticket 019e5a94).`
      )
    }
    fixtureMemoryId = fixture.id
  })

  /** Open the fixture memory page and wait for content to render. */
  async function openFixture(page: any) {
    await page.goto(`/memories/${fixtureMemoryId}`)
    await expect(
      page.locator('[data-testid="memory-page--content-section"]')
    ).toBeVisible({ timeout: 15000 })
    await expect(
      page.locator('[data-testid="memory-page--content"]')
    ).toBeVisible({ timeout: 10000 })
  }

  /** Open the in-memory search bar and run a query. */
  async function runFindQuery(page: any, query: string) {
    const isMac = process.platform === 'darwin'
    await page.keyboard.press(isMac ? 'Meta+f' : 'Control+f')
    const input = page.locator('input[placeholder="Search within this memory..."]')
    await expect(input).toBeVisible()
    await input.fill(query)
    await input.press('Enter')
    // Either the results list, "No matches", or a section button must appear.
    await page.waitForTimeout(300)
  }

  /**
   * Attach a console listener that records any `[content-search] no scroll
   * target` warnings. Returns the array (mutated) and the original handler so
   * the caller can detach later.
   */
  function captureScrollWarnings(page: any) {
    const warnings: string[] = []
    const handler = (msg: any) => {
      const text = msg.text()
      if (
        msg.type() === 'warning' &&
        text.includes('[content-search] no scroll target')
      ) {
        warnings.push(text)
      }
    }
    page.on('console', handler)
    return { warnings, detach: () => page.off('console', handler) }
  }

  test('duplicate headings: clicking the second result scrolls to the second heading, not the first', async ({
    page,
  }) => {
    await openFixture(page)
    await runFindQuery(page, 'zorblax-dup-second')

    // The fixture contains two `## Duplicate Heading zorblax-duplicate`. Only
    // the second one's BODY contains "zorblax-dup-second", so the result must
    // route us there — not to the first identically-titled heading.
    const sectionButton = page
      .locator('[class*="contentSearchSectionHeading"]')
      .filter({ hasText: 'Duplicate Heading zorblax-duplicate' })
      .first()
    await expect(sectionButton).toBeVisible()

    const allDuplicateHeadings = page.locator(
      'h2',
      { hasText: 'Duplicate Heading zorblax-duplicate' }
    )
    await expect(allDuplicateHeadings).toHaveCount(2)

    await sectionButton.click()
    await page.waitForTimeout(600)

    // The active mark proves we landed in the second
    // duplicate's body, not the identically-named first section.
    const secondBox = await allDuplicateHeadings.nth(1).boundingBox()
    const contentBox = await page.locator('[data-testid="memory-page--content"]').boundingBox()
    const activeMatch = page.locator(
      'mark[data-memory-search-match="true"][data-memory-search-active="true"]'
    )

    expect(secondBox).not.toBeNull()
    expect(contentBox).not.toBeNull()
    if (secondBox && contentBox) {
      expect(secondBox.y).toBeGreaterThanOrEqual(contentBox.y - 20)
      expect(secondBox.y).toBeLessThan(contentBox.y + contentBox.height)
    }
    await expect(activeMatch).toHaveCount(1)
    await expect(activeMatch).toHaveText('zorblax-dup-second')
    await expect(activeMatch).toBeInViewport()
  })

  test('inline-markdown heading: scrolls to a heading whose raw markdown differs from rendered text', async ({
    page,
  }) => {
    await openFixture(page)
    await runFindQuery(page, 'zorblax-inline')

    const sectionButton = page
      .locator('[class*="contentSearchSectionHeading"]')
      .first()
    await expect(sectionButton).toBeVisible()

    // The rendered heading text (after backticks/emphasis are rendered) ends
    // with "zorblax-inline" — match on that substring rather than the raw
    // markdown.
    const targetHeading = page
      .locator('h2', { hasText: 'zorblax-inline' })
      .first()
    await expect(targetHeading).toHaveCount(1)

    const beforeBox = await targetHeading.boundingBox()
    await sectionButton.click()
    await page.waitForTimeout(600)
    const afterBox = await targetHeading.boundingBox()
    const viewportHeight = page.viewportSize()?.height ?? 800

    expect(afterBox).not.toBeNull()
    if (afterBox) {
      expect(afterBox.y).toBeGreaterThanOrEqual(-20)
      expect(afterBox.y).toBeLessThan(viewportHeight)
    }
    if (beforeBox && afterBox) {
      expect(Math.abs(afterBox.y - beforeBox.y)).toBeGreaterThan(50)
    }
  })

  test('closing-ATX heading: scrolls to the heading even though raw markdown carries trailing #', async ({
    page,
  }) => {
    await openFixture(page)
    await runFindQuery(page, 'zorblax-atx')

    const sectionButton = page
      .locator('[class*="contentSearchSectionHeading"]')
      .first()
    await expect(sectionButton).toBeVisible()

    const targetHeading = page
      .locator('h2', { hasText: 'zorblax-atx' })
      .first()
    await expect(targetHeading).toHaveCount(1)

    const beforeBox = await targetHeading.boundingBox()
    await sectionButton.click()
    await page.waitForTimeout(600)
    const afterBox = await targetHeading.boundingBox()
    const viewportHeight = page.viewportSize()?.height ?? 800

    expect(afterBox).not.toBeNull()
    if (afterBox) {
      expect(afterBox.y).toBeGreaterThanOrEqual(-20)
      expect(afterBox.y).toBeLessThan(viewportHeight)
    }
    if (beforeBox && afterBox) {
      expect(Math.abs(afterBox.y - beforeBox.y)).toBeGreaterThan(50)
    }
  })

  test('h4 heading: scrolls to a level-4 heading even though buildToc skips depths > 3', async ({
    page,
  }) => {
    await openFixture(page)
    await runFindQuery(page, 'zorblax-h4-deep')

    const sectionButton = page
      .locator('[class*="contentSearchSectionHeading"]')
      .filter({ hasText: 'Deep Heading zorblax-h4-deep' })
      .first()
    await expect(sectionButton).toBeVisible()

    const targetHeading = page
      .locator('h4', { hasText: 'Deep Heading zorblax-h4-deep' })
      .first()
    await expect(targetHeading).toHaveCount(1)

    const beforeBox = await targetHeading.boundingBox()
    await sectionButton.click()
    await page.waitForTimeout(600)
    const afterBox = await targetHeading.boundingBox()
    const viewportHeight = page.viewportSize()?.height ?? 800

    expect(afterBox).not.toBeNull()
    if (afterBox) {
      expect(afterBox.y).toBeGreaterThanOrEqual(-20)
      expect(afterBox.y).toBeLessThan(viewportHeight)
    }
    if (beforeBox && afterBox) {
      expect(Math.abs(afterBox.y - beforeBox.y)).toBeGreaterThan(50)
    }
  })

  test('fenced-code fake heading: click falls back gracefully and warns instead of silently no-opping', async ({
    page,
  }) => {
    await openFixture(page)

    const { warnings, detach } = captureScrollWarnings(page)
    try {
      await runFindQuery(page, 'zorblax-fake-one')

      const sectionButton = page
        .locator('[class*="contentSearchSectionHeading"]')
        .first()
      await expect(sectionButton).toBeVisible()

      const beforeScrollY = await page.evaluate(() => window.scrollY)
      await sectionButton.click()
      await page.waitForTimeout(600)
      const afterScrollY = await page.evaluate(() => window.scrollY)

      // Either:
      //   (a) the click triggered a fallback scroll (top-of-content or
      //       nearest-real-heading at/before the offset), OR
      //   (b) the API filtered the fenced fake heading out so it never
      //       reaches the client, OR
      //   (c) the handler logged the documented `[content-search] no scroll
      //       target` warning so the failure isn't silent.
      // A pure silent no-op (no scroll AND no warning AND a visible click
      // target) is the regression we're guarding against.
      const scrolled = afterScrollY !== beforeScrollY
      const warned = warnings.length > 0
      expect(scrolled || warned).toBeTruthy()
    } finally {
      detach()
    }
  })

  test('h2 happy path on the fixture (regression sanity check)', async ({
    page,
  }) => {
    await openFixture(page)
    await runFindQuery(page, 'zorblax-plain')

    const sectionButton = page
      .locator('[class*="contentSearchSectionHeading"]')
      .filter({ hasText: 'Plain Heading Token zorblax-plain' })
      .first()
    await expect(sectionButton).toBeVisible()

    const targetHeading = page
      .locator('h2', { hasText: 'Plain Heading Token zorblax-plain' })
      .first()
    const beforeBox = await targetHeading.boundingBox()
    await sectionButton.click()
    await page.waitForTimeout(600)
    const afterBox = await targetHeading.boundingBox()

    if (beforeBox && afterBox) {
      expect(Math.abs(afterBox.y - beforeBox.y)).toBeGreaterThan(50)
    }
    const viewportHeight = page.viewportSize()?.height ?? 800
    if (afterBox) {
      expect(afterBox.y).toBeGreaterThanOrEqual(-20)
      expect(afterBox.y).toBeLessThan(viewportHeight)
    }
  })

  test('trailing-section result scrolls near the bottom of the document', async ({
    page,
  }) => {
    await openFixture(page)
    await runFindQuery(page, 'zorblax-trailing')

    const sectionButton = page
      .locator('[class*="contentSearchSectionHeading"]')
      .filter({ hasText: 'Trailing Section zorblax-trailing' })
      .first()
    await expect(sectionButton).toBeVisible()

    const targetHeading = page
      .locator('h2', { hasText: 'Trailing Section zorblax-trailing' })
      .first()
    const beforeBox = await targetHeading.boundingBox()
    await sectionButton.click()
    await page.waitForTimeout(600)
    const afterBox = await targetHeading.boundingBox()
    const viewportHeight = page.viewportSize()?.height ?? 800

    expect(afterBox).not.toBeNull()
    if (afterBox) {
      expect(afterBox.y).toBeGreaterThanOrEqual(-20)
      expect(afterBox.y).toBeLessThan(viewportHeight)
    }
    if (beforeBox && afterBox) {
      expect(Math.abs(afterBox.y - beforeBox.y)).toBeGreaterThan(50)
    }
  })
})
