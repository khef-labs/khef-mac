import { test, expect } from '@playwright/test'
import { expectNoVisibleErrors, resolveApiBase } from './utils/test-helpers'

// Note: /sessions keeps live/polling connections open, so networkidle never
// settles — wait on concrete selectors instead of load state.

// The "Filter by name" input must query the server (name_q), not filter the
// already-loaded page client-side. The list loads only the newest 100 sessions,
// so a client-side filter silently hides every older match.
test.describe('Sessions name filter', () => {
  const PAGE_LIMIT = 100

  test('finds a session older than the loaded page', async ({ page, request }) => {
    const apiBase = await resolveApiBase(request)

    // Find a nickname that exists in the DB but falls outside the newest page.
    const pageRes = await request.get(
      `${apiBase}/sessions?assistant=claude-code&limit=${PAGE_LIMIT}&sort=started_at&order=desc`
    )
    const loaded = await pageRes.json()
    const loadedNicks = new Set<string>(
      (loaded.sessions || []).map((s: any) => s.nickname).filter(Boolean)
    )

    const total: number = loaded.pagination?.total ?? 0
    test.skip(
      total <= PAGE_LIMIT,
      `needs more than ${PAGE_LIMIT} synced sessions to exercise the regression`
    )

    const deepRes = await request.get(
      `${apiBase}/sessions?assistant=claude-code&limit=500&offset=${PAGE_LIMIT}&sort=started_at&order=desc`
    )
    const deep = await deepRes.json()
    const target = (deep.sessions || []).find(
      (s: any) => s.nickname && !loadedNicks.has(s.nickname)
    )
    test.skip(!target, 'no nicknamed session exists beyond the first page')

    await page.goto('/sessions')

    const nameFilter = page.locator('[data-testid="sessions-section--name-filter"]')
    await expect(nameFilter).toBeVisible({ timeout: 15000 })

    await nameFilter.fill(target.nickname)

    // The matching row must appear even though it was never in the loaded page.
    await expect(page.locator(`[data-testid="session-card--${target.id}"]`)).toBeVisible({
      timeout: 15000,
    })

    await expectNoVisibleErrors(page)
  })

  test('narrows the list and restores it when cleared', async ({ page, request }) => {
    const apiBase = await resolveApiBase(request)
    const res = await request.get(
      `${apiBase}/sessions?assistant=claude-code&limit=${PAGE_LIMIT}&sort=started_at&order=desc`
    )
    const data = await res.json()
    const withNick = (data.sessions || []).find((s: any) => s.nickname)
    test.skip(!withNick, 'no nicknamed sessions available')

    await page.goto('/sessions')

    const nameFilter = page.locator('[data-testid="sessions-section--name-filter"]')
    await expect(nameFilter).toBeVisible({ timeout: 15000 })

    const rows = page.locator('[data-testid^="session-card--"]')
    await expect.poll(() => rows.count(), { timeout: 15000 }).toBeGreaterThan(0)
    const unfiltered = await rows.count()

    await nameFilter.fill(withNick.nickname)
    await expect(page.locator(`[data-testid="session-card--${withNick.id}"]`)).toBeVisible({
      timeout: 15000,
    })

    // Poll until the debounced server refetch has replaced the list: every
    // visible row must match the typed name.
    const nick = withNick.nickname.toLowerCase()
    await expect
      .poll(
        async () => {
          const texts = await rows.allInnerTexts()
          return texts.length > 0 && texts.every(t => t.toLowerCase().includes(nick))
        },
        { timeout: 15000 }
      )
      .toBe(true)
    expect(await rows.count()).toBeLessThanOrEqual(unfiltered)

    await nameFilter.fill('')
    await expect.poll(() => rows.count(), { timeout: 15000 }).toBe(unfiltered)

    await expectNoVisibleErrors(page)
  })
})
