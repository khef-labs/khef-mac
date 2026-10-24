import { test, expect } from '@playwright/test'
import { expectNoVisibleErrors, resolveApiBase } from './utils/test-helpers'

// Note: /sessions keeps live/polling connections open, so networkidle never
// settles — wait on concrete selectors instead of load state.

test.describe('Sessions list redesign', () => {
  for (const assistant of ['claude-code', 'codex-cli']) {
    test(`sorts active sessions by context descending for ${assistant}`, async ({ page }) => {
      const sessions = [
        { id: 'low', nickname: 'low', transcript: { context_window_tokens: 100_000 } },
        { id: 'unknown', nickname: 'unknown', transcript: null },
        { id: 'high', nickname: 'high', transcript: { context_window_tokens: 900_000 } },
        { id: 'middle', nickname: 'middle', transcript: { context_window_tokens: 500_000 } },
        { id: 'agent-hidden', nickname: 'agent-hidden', transcript: { context_window_tokens: 950_000 } },
      ]
      await page.route('**/api/sse*', route => route.abort())
      await page.route('**/api/sessions/counts', route => route.fulfill({ json: {
        counts: [{ assistant_handle: assistant, assistant_name: assistant, total: 5, active: 5 }],
      } }))
      await page.route('**/api/active-sessions*', route => route.fulfill({ json: { sessions } }))
      await page.route(/\/api\/sessions\?/, route => route.fulfill({ json: {
        sessions: [], pagination: { total: 0, limit: 100, offset: 0 },
      } }))
      await page.goto(`/sessions?assistant=${assistant}`)
      const rows = page.locator('[data-testid="sessions-section--active"] [data-testid^="active-session--"]')
      await expect(rows).toHaveCount(4)
      expect(await rows.evaluateAll(elements => elements.map(element => element.getAttribute('data-testid'))))
        .toEqual(['active-session--high', 'active-session--middle', 'active-session--low', 'active-session--unknown'])
      await page.getByTestId('sessions-section--hide-agents-filter').click()
      await expect(rows).toHaveCount(5)
      await expect(rows.first()).toHaveAttribute('data-testid', 'active-session--agent-hidden')
    })
  }

  test('collects active sessions and hides background agents and unnamed sessions by default', async ({ page, request }) => {
    const apiBase = await resolveApiBase(request)
    const [activeRes, sessionsRes] = await Promise.all([
      request.get(`${apiBase}/active-sessions?assistant=claude-code&status=active`),
      request.get(`${apiBase}/sessions?assistant=claude-code&limit=100&sort=started_at&order=desc`),
    ])
    const activeData = await activeRes.json()
    const sessionsData = await sessionsRes.json()
    const visibleActive = (activeData.sessions || []).filter((session: any) =>
      !!session.nickname && !/^agent-/i.test(session.nickname) && !/^agent-/i.test(session.id)
    )
    const agentSession = (sessionsData.sessions || []).find((session: any) =>
      /^agent-/i.test(session.nickname || '') || /^agent-/i.test(session.id)
    )
    const unnamedSession = (sessionsData.sessions || []).find((session: any) =>
      !session.nickname && !/^agent-/i.test(session.id)
    )

    await page.goto('/sessions?assistant=claude-code')
    await page.waitForSelector('[data-testid="sessions-section--hide-agents-filter"]', { timeout: 20000 })

    const hideAgents = page.locator('[data-testid="sessions-section--hide-agents-filter"]')
    await expect(hideAgents).toHaveAttribute('aria-pressed', 'true')

    if (visibleActive.length > 0) {
      const activeSection = page.locator('[data-testid="sessions-section--active"]')
      await expect(activeSection).toBeVisible()
      await expect(activeSection.locator('[data-testid^="active-session--"]')).toHaveCount(visibleActive.length)
    }

    if (agentSession) {
      const row = page.locator(`[data-testid="session-card--${agentSession.id}"]`)
      await expect(row).toHaveCount(0)
      await hideAgents.click()
      await page.locator('[data-testid="sessions-section--name-filter"]').fill(agentSession.nickname || agentSession.id)
      await expect(row).toBeVisible({ timeout: 15000 })
    }

    if (unnamedSession) {
      await page.locator('[data-testid="sessions-section--name-filter"]').fill('')
      if (await hideAgents.getAttribute('aria-pressed') === 'false') await hideAgents.click()
      await expect(page.locator(`[data-testid="session-card--${unnamedSession.id}"]`)).toHaveCount(0)
    }

    await expectNoVisibleErrors(page)
  })

  test('renders the single control row and column header', async ({ page }) => {
    await page.goto('/sessions')
    await page.waitForSelector('[data-testid^="session-card--"]', { timeout: 20000 })

    // One search field replaces the old search box + mode toggle + name input.
    await expect(page.locator('[data-testid="sessions-section--name-filter"]')).toBeVisible()
    await expect(page.locator('[data-testid="sessions-section--summarized-filter"]')).toBeVisible()

    // Live counts replaced the static subtitle.
    const subline = page.locator('[data-testid="sessions-page--subline"]')
    await expect(subline).toBeVisible()
    await expect(subline).not.toContainText('Browse synced sessions')

    // The column header is new; the summary column is gone.
    const header = page.locator('[class*="_recentHeaderRow_"]').first()
    await expect(header).toBeVisible()
    for (const label of ['Session', 'Project', 'Msgs', 'Context', 'Updated']) {
      await expect(header).toContainText(label)
    }
    await expect(page.locator('[class*="_recentSummary_"]')).toHaveCount(0)

    await expectNoVisibleErrors(page)
  })

  test('summary marker opens a peek without navigating', async ({ page, request }) => {
    const apiBase = await resolveApiBase(request)
    const res = await request.get(`${apiBase}/sessions?assistant=claude-code&has_summary=true&limit=1`)
    const data = await res.json()
    test.skip(!data.sessions?.length, 'no session with a summary snapshot')

    await page.goto('/sessions')
    await page.waitForSelector('[data-testid^="session-card--"]', { timeout: 20000 })

    const markers = page.locator('[data-testid="session-row--summary-marker"]')
    await expect.poll(() => markers.count(), { timeout: 15000 }).toBeGreaterThan(0)

    // Markers render only on rows that have a summary, never on every row.
    const rowCount = await page.locator('[data-testid^="session-card--"]').count()
    expect(await markers.count()).toBeLessThan(rowCount)

    const listUrl = page.url()
    await markers.first().scrollIntoViewIfNeeded()
    await markers.first().click()

    const peek = page.locator('[data-testid="session-row--summary-peek"]')
    await expect(peek).toBeVisible({ timeout: 15000 })
    await expect(peek).toContainText('Summary')
    // Clicking the marker must not follow the row's link.
    expect(page.url()).toBe(listUrl)

    // Escape closes it.
    await page.keyboard.press('Escape')
    await expect(peek).toBeHidden()

    await expectNoVisibleErrors(page)
  })

  test('peek shows the short description when there is no snapshot', async ({ page, request }) => {
    const apiBase = await resolveApiBase(request)
    // A description-only session: flagged, but with no snapshot to fetch.
    const res = await request.get(`${apiBase}/sessions?assistant=claude-code&has_summary=true&limit=100`)
    const data = await res.json()
    const descOnly = (data.sessions || []).find((s: any) => s.summary && !s.summary_updated_at)
    test.skip(!descOnly, 'no description-only session available')

    await page.goto('/sessions')
    await page.waitForSelector('[data-testid^="session-card--"]', { timeout: 20000 })

    // Narrow to flagged rows so the target is on the first page of its group.
    await page.locator('[data-testid="sessions-section--summarized-filter"]').click()
    const marker = page
      .locator(`[data-testid="session-card--${descOnly.id}"] [data-testid="session-row--summary-marker"]`)
    await expect(marker).toBeVisible({ timeout: 15000 })

    await marker.scrollIntoViewIfNeeded()
    await marker.click()

    const peek = page.locator('[data-testid="session-row--summary-peek"]')
    await expect(peek).toBeVisible({ timeout: 15000 })
    // The description is the body, and nothing sits in a permanent loading state.
    await expect(peek).toContainText(descOnly.summary.slice(0, 40))
    await expect(peek).not.toContainText('Fetching summary')
    await expect(peek).not.toContainText('No summary yet')

    await expectNoVisibleErrors(page)
  })

  test('peek near the bottom opens upward and does not resize the page', async ({ page }) => {
    // Opening downward off the bottom of the scroll container grows its
    // scrollHeight, which shifts content under the cursor, drops the hover and
    // closes the panel — the page springs back and the cycle repeats as a
    // flicker. The panel must stay inside the container instead.
    await page.setViewportSize({ width: 1400, height: 800 })
    await page.goto('/sessions')
    await page.waitForSelector('[data-testid^="session-card--"]', { timeout: 20000 })

    // Tag the real scroll container (AppShell scrolls its content, not the body).
    const hasScroller = await page.evaluate(() => {
      const els = Array.from(document.querySelectorAll('*')) as HTMLElement[]
      const s = els.find(e => e.scrollHeight > e.clientHeight + 50 && getComputedStyle(e).overflowY === 'auto')
      if (!s) return false
      s.setAttribute('data-scroller', '1')
      s.scrollTop = s.scrollHeight
      return true
    })
    test.skip(!hasScroller, 'list too short to scroll at this viewport')

    const markers = page.locator('[data-testid="session-row--summary-marker"]')
    await expect.poll(() => markers.count(), { timeout: 15000 }).toBeGreaterThan(0)

    // The lowest marker currently on screen is the one at risk.
    const count = await markers.count()
    let target = -1
    let targetY = -1
    for (let i = 0; i < count; i++) {
      const box = await markers.nth(i).boundingBox()
      if (box && box.y > 0 && box.y < 800 && box.y > targetY) {
        target = i
        targetY = box.y
      }
    }
    test.skip(target < 0, 'no marker visible near the bottom')

    const before = await page.evaluate(
      () => (document.querySelector('[data-scroller]') as HTMLElement).scrollHeight
    )

    await markers.nth(target).click()
    const peek = page.locator('[data-testid="session-row--summary-peek"]')
    await expect(peek).toBeVisible({ timeout: 15000 })

    const after = await page.evaluate(() => {
      const s = document.querySelector('[data-scroller]') as HTMLElement
      const p = document.querySelector('[data-testid="session-row--summary-peek"]') as HTMLElement
      const sr = s.getBoundingClientRect()
      const pr = p.getBoundingClientRect()
      return {
        scrollHeight: s.scrollHeight,
        spaceBelow: Math.round(sr.bottom - pr.bottom),
        spaceAbove: Math.round(pr.top - sr.top),
      }
    })

    // The panel fits inside the container on both edges, and opening it changed
    // nothing about the scrollable area.
    expect(after.scrollHeight).toBe(before)
    expect(after.spaceBelow).toBeGreaterThanOrEqual(0)
    expect(after.spaceAbove).toBeGreaterThanOrEqual(0)

    await expectNoVisibleErrors(page)
  })

  test('Summarized filter narrows the list to rows with a marker', async ({ page, request }) => {
    const apiBase = await resolveApiBase(request)
    const res = await request.get(`${apiBase}/sessions?assistant=claude-code&has_summary=true&limit=1`)
    const data = await res.json()
    test.skip(!data.sessions?.length, 'no session with a summary snapshot')

    await page.goto('/sessions')
    await page.waitForSelector('[data-testid^="session-card--"]', { timeout: 20000 })

    const rows = page.locator('[data-testid^="session-card--"]')
    const markers = page.locator('[data-testid="session-row--summary-marker"]')
    const before = await rows.count()

    await page.locator('[data-testid="sessions-section--summarized-filter"]').click()

    // Every remaining row carries a marker.
    await expect
      .poll(async () => {
        const [r, m] = [await rows.count(), await markers.count()]
        return r > 0 && r === m
      }, { timeout: 15000 })
      .toBe(true)
    expect(await rows.count()).toBeLessThanOrEqual(before)

    await expectNoVisibleErrors(page)
  })
})
