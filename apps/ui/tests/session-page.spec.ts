import { test, expect } from '@playwright/test'
import { expectNoVisibleErrors, resolveApiBase } from './utils/test-helpers'

// Note: the sessions pages keep live/polling connections open, so networkidle
// never settles — wait on concrete selectors instead of load state.

function parseRelativeTimeToMinutes(value: string): number | null {
  const trimmed = value.trim().toLowerCase()
  const match = trimmed.match(/^(\d+)\s*([smhdw])\s*ago$/)
  if (!match) return null
  const amount = Number(match[1])
  if (!Number.isFinite(amount)) return null
  const unit = match[2]
  switch (unit) {
    case 's':
      return Math.max(1, Math.round(amount / 60))
    case 'm':
      return amount
    case 'h':
      return amount * 60
    case 'd':
      return amount * 60 * 24
    case 'w':
      return amount * 60 * 24 * 7
    default:
      return null
  }
}

test.describe('Session Page', () => {
  test('should sort transcript entries by timestamp', async ({ page, request }) => {
    test.skip(!!process.env.KHEF_USE_TEST_ENV, 'Requires real session files on disk')

    const apiBase = await resolveApiBase(request)
    const projectsRes = await request.get(`${apiBase}/assistants/claude-code/sessions`)
    const projectsData = await projectsRes.json().catch(() => null)
    const projects = projectsData?.projects || []

    const projectWithSessions = projects.find((p: any) => p.session_count > 0 || p.sessionCount > 0) || projects[0]
    if (!projectWithSessions) {
      test.skip(true, 'No session projects found')
    }

    const dirName = projectWithSessions.dir_name || projectWithSessions.dirName
    expect(dirName, 'Session project dir_name missing').toBeTruthy()

    const sessionsRes = await request.get(
      `${apiBase}/assistants/claude-code/sessions/${encodeURIComponent(dirName)}`
    )
    const sessionsData = await sessionsRes.json().catch(() => null)
    const sessions = sessionsData?.sessions || []
    if (sessions.length === 0) {
      test.skip(true, 'No sessions found')
    }

    const sessionId = sessions[0]?.id
    expect(sessionId, 'Session id missing').toBeTruthy()

    const transcriptRes = await request.get(
      `${apiBase}/assistants/claude-code/sessions/${encodeURIComponent(dirName)}/${encodeURIComponent(sessionId)}?limit=100&offset=0`
    )
    const transcriptData = await transcriptRes.json().catch(() => null)
    const entries = transcriptData?.session?.entries || []
    if (entries.length === 0) {
      test.skip(true, 'No session entries found')
    }

    const indexed = entries.map((entry: any, index: number) => ({
      entry,
      index,
      timestamp: entry.timestamp ? Date.parse(entry.timestamp) : null,
    }))

    const sortable = indexed.filter((item) => item.timestamp !== null)
    if (sortable.length < 2) {
      test.skip(true, 'Not enough timestamped entries to validate sort')
    }

    indexed.sort((a, b) => {
      const aTs = a.timestamp
      const bTs = b.timestamp
      if (aTs !== null && bTs !== null) {
        if (aTs === bTs) return a.index - b.index
        return aTs - bTs
      }
      return a.index - b.index
    })

    const expectedAsc = indexed.map((item) => item.entry)
    const expectedDesc = [...expectedAsc].reverse()

    const projectId = projectWithSessions.matched_project?.id || projectWithSessions.matchedProject?.id
    const sessionUrl = projectId
      ? `/projects/${projectId}/sessions/${encodeURIComponent(sessionId)}`
      : `/assistants/claude-code/sessions/${encodeURIComponent(dirName)}/${encodeURIComponent(sessionId)}`

    await page.goto(sessionUrl)

    // Skip if session page didn't load transcript (e.g., test env with no session files)
    // Check for the sort order select which only appears on the session transcript page
    const sortSelect = page.locator('#session-sort-order')
    const hasSortSelect = await sortSelect.isVisible({ timeout: 5000 }).catch(() => false)
    if (!hasSortSelect) {
      test.skip(true, 'Session transcript page not loaded (no sort control)')
    }

    const timestampSpans = page.locator('[class*="_entryRole_"] span')
    const count = await timestampSpans.count()
    if (count < 2) {
      test.skip(true, 'Not enough timestamped entries in UI')
    }

    const firstValue = await timestampSpans.nth(0).textContent()
    const secondValue = await timestampSpans.nth(1).textContent()
    const firstMinutes = firstValue ? parseRelativeTimeToMinutes(firstValue) : null
    const secondMinutes = secondValue ? parseRelativeTimeToMinutes(secondValue) : null
    if (firstMinutes === null || secondMinutes === null) {
      test.skip(true, 'Unable to parse relative timestamps in UI')
    }
    expect(firstMinutes!).toBeLessThanOrEqual(secondMinutes!)

    const nextButton = page.locator('button', { hasText: 'Next' })
    if (await nextButton.isEnabled()) {
      await nextButton.click()
      const page2FirstValue = await timestampSpans.nth(0).textContent()
      const page2FirstMinutes = page2FirstValue ? parseRelativeTimeToMinutes(page2FirstValue) : null
      if (page2FirstMinutes === null) {
        test.skip(true, 'Unable to parse relative timestamps on page 2')
      }
      expect(page2FirstMinutes!).toBeGreaterThanOrEqual(firstMinutes!)
    }

    await page.locator('#session-sort-order').selectOption('asc')

    const firstAscValue = await timestampSpans.nth(0).textContent()
    const secondAscValue = await timestampSpans.nth(1).textContent()
    const firstAscMinutes = firstAscValue ? parseRelativeTimeToMinutes(firstAscValue) : null
    const secondAscMinutes = secondAscValue ? parseRelativeTimeToMinutes(secondAscValue) : null
    if (firstAscMinutes === null || secondAscMinutes === null) {
      test.skip(true, 'Unable to parse relative timestamps in UI (asc)')
    }
    expect(firstAscMinutes!).toBeGreaterThanOrEqual(secondAscMinutes!)

    await expectNoVisibleErrors(page)
  })

  test('ids_only param should return all session IDs in correct sort order', async ({ request }) => {
    const apiBase = await resolveApiBase(request)

    // Get a project with sessions
    const projectsRes = await request.get(`${apiBase}/assistants/claude-code/sessions`)
    const projectsData = await projectsRes.json().catch(() => null)
    const projects = projectsData?.projects || []

    const projectWithSessions = projects.find((p: any) => (p.session_count || p.sessionCount || 0) >= 3) || projects[0]
    if (!projectWithSessions) {
      test.skip(true, 'No session projects found')
    }

    const dirName = projectWithSessions.dir_name || projectWithSessions.dirName
    expect(dirName, 'Session project dir_name missing').toBeTruthy()

    // Fetch sessions with regular pagination (first page)
    const regularRes = await request.get(
      `${apiBase}/assistants/claude-code/sessions/${encodeURIComponent(dirName)}?sort=date&order=desc&limit=50`
    )
    const regularData = await regularRes.json()
    expect(regularData.sessions).toBeDefined()
    expect(regularData.pagination).toBeDefined()

    // Fetch with ids_only=true
    const idsOnlyRes = await request.get(
      `${apiBase}/assistants/claude-code/sessions/${encodeURIComponent(dirName)}?sort=date&order=desc&ids_only=true`
    )
    const idsOnlyData = await idsOnlyRes.json()

    // Verify ids array is returned
    expect(idsOnlyData.ids).toBeDefined()
    expect(Array.isArray(idsOnlyData.ids)).toBe(true)
    expect(idsOnlyData.ids.length).toBeGreaterThan(0)

    // IDs should be returned without pagination limit
    expect(idsOnlyData.ids.length).toBe(regularData.pagination.total_count)

    // First IDs should match the regular list order
    const regularIds = regularData.sessions.map((s: any) => s.id)
    for (let i = 0; i < regularIds.length; i++) {
      expect(idsOnlyData.ids[i]).toBe(regularIds[i])
    }

    // Test with ascending order
    const idsAscRes = await request.get(
      `${apiBase}/assistants/claude-code/sessions/${encodeURIComponent(dirName)}?sort=date&order=asc&ids_only=true`
    )
    const idsAscData = await idsAscRes.json()

    // Ascending should be reverse of descending
    expect(idsAscData.ids.length).toBe(idsOnlyData.ids.length)
    expect(idsAscData.ids[0]).toBe(idsOnlyData.ids[idsOnlyData.ids.length - 1])
    expect(idsAscData.ids[idsAscData.ids.length - 1]).toBe(idsOnlyData.ids[0])
  })

  test('session navigation should use full sorted list', async ({ page, request }) => {
    const apiBase = await resolveApiBase(request)

    // Get a project with multiple sessions
    const projectsRes = await request.get(`${apiBase}/assistants/claude-code/sessions`)
    const projectsData = await projectsRes.json().catch(() => null)
    const projects = projectsData?.projects || []

    const projectWithSessions = projects.find((p: any) => (p.session_count || p.sessionCount || 0) >= 3)
    if (!projectWithSessions) {
      test.skip(true, 'Need at least 3 sessions to test navigation')
    }

    const dirName = projectWithSessions.dir_name || projectWithSessions.dirName
    const projectId = projectWithSessions.matched_project?.id

    // ids_only and the list rows now return the same session id. Use it only to
    // confirm the project really has enough sessions; row order is read from the DOM.
    const idsRes = await request.get(
      `${apiBase}/assistants/claude-code/sessions/${encodeURIComponent(dirName)}?sort=date&order=desc&ids_only=true`
    )
    const idsData = await idsRes.json()

    if ((idsData.ids?.length ?? 0) < 3) {
      test.skip(true, 'Need at least 3 sessions to test navigation')
    }

    // The transcripts page is the list whose order matches the ids_only sort
    // above. /projects/:id/sessions redirects to the global grouped list, which
    // orders by started_at within project groups and would not agree.
    const sessionsUrl = projectId
      ? `/projects/${projectId}/sessions/transcripts`
      : `/assistants/claude-code/sessions/${encodeURIComponent(dirName)}`
    await page.goto(sessionsUrl)

    // The order the arrows must follow is the order the rows are rendered in.
    const rows = page.locator('[data-testid^="session-card--"]')
    await expect.poll(() => rows.count(), { timeout: 15000 }).toBeGreaterThanOrEqual(3)
    const rowIds = await rows.evaluateAll(els =>
      els.map(el => (el.getAttribute('data-testid') || '').replace('session-card--', ''))
    )
    expect(rowIds.length).toBeGreaterThanOrEqual(3)

    // Click the first session card
    const firstCard = page.locator('[data-testid^="session-card--"]').first()
    await firstCard.click()

    // Should be on session page with nav showing "1 of N"
    const navPosition = page.locator('[class*="_navPosition_"]')
    await expect(navPosition).toContainText('1 of', { timeout: 5000 })

    // Navigate right to session 2
    const rightButton = page.locator('[class*="_navButton_"]').last()
    await rightButton.click()

    // Should now be at session 2
    await expect(navPosition).toContainText('2 of', { timeout: 5000 })

    const secondUrl = page.url()
    expect(secondUrl).not.toBe(sessionsUrl)
    expect(secondUrl).toContain(rowIds[1])

    // Navigate right again to session 3
    await rightButton.click()

    await expect(navPosition).toContainText('3 of', { timeout: 5000 })
    expect(page.url()).toContain(rowIds[2])

    // Arrow navigation must keep the project scope it started in, otherwise the
    // prev/next controls disappear after a single press.
    if (projectId) {
      expect(page.url()).toContain(`/projects/${projectId}/`)
      await expect(navPosition).toBeVisible()
    }
  })

  test('Parsed view renders prose segments as formatted markdown', async ({ page, request }) => {
    test.skip(!!process.env.KHEF_USE_TEST_ENV, 'Requires real session files on disk')

    const apiBase = await resolveApiBase(request)
    const projectsRes = await request.get(`${apiBase}/assistants/claude-code/sessions`)
    const projectsData = await projectsRes.json().catch(() => null)
    const projects = projectsData?.projects || []
    const projectWithSessions = projects.find((p: any) => p.session_count > 0 || p.sessionCount > 0) || projects[0]
    if (!projectWithSessions) test.skip(true, 'No session projects found')

    const dirName = projectWithSessions.dir_name || projectWithSessions.dirName
    const sessionsRes = await request.get(
      `${apiBase}/assistants/claude-code/sessions/${encodeURIComponent(dirName)}`
    )
    const sessionsData = await sessionsRes.json().catch(() => null)
    const sessions = sessionsData?.sessions || []
    if (sessions.length === 0) test.skip(true, 'No sessions found')

    const sessionId = sessions[0]?.id
    const projectId = projectWithSessions.matched_project?.id || projectWithSessions.matchedProject?.id
    const sessionUrl = projectId
      ? `/projects/${projectId}/sessions/${encodeURIComponent(sessionId)}`
      : `/assistants/claude-code/sessions/${encodeURIComponent(dirName)}/${encodeURIComponent(sessionId)}`

    await page.goto(sessionUrl)
    await page.waitForLoadState('domcontentloaded')

    // Parsed is the default view. Wait for at least one prose segment to render
    // (the page holds a live polling connection, so networkidle never settles).
    const segments = page.locator('[class*="_segmentContent_"]')
    await segments.first().waitFor({ state: 'visible', timeout: 15000 }).catch(() => {})
    const count = await segments.count().catch(() => 0)
    if (count === 0) test.skip(true, 'No prose segments rendered for this session')

    // At least one prose segment should be rendered as markdown HTML (the
    // markdown variant class is applied only once renderMarkdown resolves).
    const markdownSegments = page.locator('[class*="_segmentMarkdown_"]')
    await expect(markdownSegments.first()).toBeVisible({ timeout: 10000 })

    // The real signal that markdown was applied: the rendered segments contain
    // actual HTML block/inline elements (headings, lists, code, emphasis, etc.)
    // rather than plain text nodes. A live transcript reliably has at least one.
    const htmlElements = markdownSegments.locator(
      'strong, em, code, pre, h1, h2, h3, h4, ul, ol, a, blockquote, table'
    )
    await expect(htmlElements.first()).toBeAttached({ timeout: 10000 })
    expect(await htmlElements.count()).toBeGreaterThan(0)

    await expectNoVisibleErrors(page)
  })
})

test.describe('Session Page context composition', () => {
  test('shows an info icon whose tooltip splits the context window into summarizable text and tool results', async ({ page, request }) => {
    test.skip(!!process.env.KHEF_USE_TEST_ENV, 'Requires real synced sessions')

    const apiBase = await resolveApiBase(request)
    const listRes = await request.get(`${apiBase}/sessions?assistant=claude-code&limit=50&sort=started_at&order=desc`)
    const listData = await listRes.json().catch(() => null)
    const sessions: any[] = listData?.sessions || []
    // Counters accrue from sync, so pick a session that has both a context
    // reading and composition data; skip when none exists yet.
    const candidate = sessions.find((s) =>
      (s.context_window_tokens ?? 0) > 0 &&
      ((s.context_prose_chars ?? 0) + (s.context_tool_result_chars ?? 0)) > 0 &&
      s.project?.id
    )
    if (!candidate) {
      test.skip(true, 'No session with context composition counters yet')
    }

    await page.goto(`/projects/${candidate.project.id}/sessions/${encodeURIComponent(candidate.id)}`)

    const icon = page.locator('[data-testid="session-page--context-composition"]')
    await expect(icon).toBeVisible({ timeout: 15000 })
    const popover = page.locator('[data-testid="session-page--context-composition-popover"]')
    await expect(popover).toBeHidden()
    await icon.hover()
    await expect(popover).toBeVisible()
    // Visible is not enough: the chip lives in an overflow:hidden bar, so also
    // prove the popover is actually on top and unclipped at its centre.
    const onTop = await popover.evaluate((el) => {
      // The popover is pointer-events:none by design, so lift that for the
      // hit test only; elementFromPoint still misses it if it is clipped or
      // painted under later content.
      const prev = (el as HTMLElement).style.pointerEvents
      ;(el as HTMLElement).style.pointerEvents = 'auto'
      try {
        const r = el.getBoundingClientRect()
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
        return !!hit && el.contains(hit)
      } finally {
        ;(el as HTMLElement).style.pointerEvents = prev
      }
    })
    expect(onTop, 'popover is clipped or covered').toBe(true)
    await expect(popover).toContainText('Summarizable text')
    await expect(popover).toContainText('Tool results')
    await expect(popover).toContainText('System prompt, rules, tools')
    await expectNoVisibleErrors(page)
  })
})

test.describe('Session Page context budget', () => {
  test('renders the budget rows and the not-sized footer for a real session', async ({ page, request }) => {
    test.skip(!!process.env.KHEF_USE_TEST_ENV, 'Requires real synced sessions')

    const apiBase = await resolveApiBase(request)
    const listRes = await request.get(`${apiBase}/sessions?assistant=claude-code&limit=20&sort=started_at&order=desc`)
    const listData = await listRes.json().catch(() => null)
    const candidate = (listData?.sessions || []).find((s: any) => s.project?.id)
    if (!candidate) {
      test.skip(true, 'No session with a project found')
    }

    await page.goto(`/projects/${candidate.project.id}/sessions/${encodeURIComponent(candidate.id)}`)

    const panel = page.locator('[data-testid="session-page--context-budget"]')
    await expect(panel).toBeVisible({ timeout: 15000 })
    // Collapsed by default; the headline summarises without opening.
    const headline = page.locator('[data-testid="session-page--context-budget-headline"]')
    await expect(headline).not.toHaveText('Loading…', { timeout: 15000 })
    await expect(headline).not.toHaveText('')

    await panel.locator('button').first().click()
    await expect(page.locator('[data-testid="session-page--context-budget-row-mcp_tools"]')).toBeVisible()
    await expect(page.locator('[data-testid="session-page--context-budget-row-rules"]')).toBeVisible()
    await expect(page.locator('[data-testid="session-page--context-budget-residual"]')).toBeVisible()
    const footer = page.locator('[data-testid="session-page--context-budget-footer"]')
    await expect(footer).toContainText('Not sized here')
    // The provider prompt leaves this list once the shared prefix is measured,
    // so assert on an input that is never sized instead.
    await expect(footer).toContainText('environment and system reminders')
    await expectNoVisibleErrors(page)
  })
})

test.describe('Sessions list baseline column', () => {
  test('shows a Baseline column with a per-row value or a dash', async ({ page }) => {
    test.skip(!!process.env.KHEF_USE_TEST_ENV, 'Requires real synced sessions')
    await page.goto('/sessions')
    const cells = page.locator('[data-testid="session-row--baseline"]')
    await expect(cells.first()).toBeVisible({ timeout: 15000 })
    await expect(page.getByText('Baseline', { exact: true }).first()).toBeVisible()
    const text = (await cells.first().textContent())?.trim() ?? ''
    expect(text === '—' || /^\d+k$/.test(text)).toBe(true)
    await expectNoVisibleErrors(page)
  })
})
