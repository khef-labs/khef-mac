import { test, expect } from '@playwright/test'
import { resolveApiBase, expectNoVisibleErrors, dismissSplash } from './utils/test-helpers'

test.describe('Session Summaries page', () => {
  let apiBase = ''

  test.beforeAll(async ({ request }) => {
    apiBase = await resolveApiBase(request)
  })

  test('global unknown route renders the 404 NotFound page', async ({ page }) => {
    await page.goto('/this-route-truly-does-not-exist-xyz')
    await dismissSplash(page)
    await expect(page.locator('[data-testid="not-found-page"]')).toBeVisible()
    await expect(page.locator('[data-testid="not-found-page--home"]')).toBeVisible()
  })

  test('unknown session shows a 404 not-found state', async ({ page }) => {
    await page.goto('/sessions/00000000-0000-0000-0000-000000000000/summaries')
    await dismissSplash(page)
    await expect(page.locator('[data-testid="not-found-page"]')).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Session not found' })).toBeVisible()
  })

  test('renders tabs and search for a real session, and switches tabs', async ({ page, request }) => {
    const res = await request.get(`${apiBase}/sessions?limit=1`)
    test.skip(!res.ok(), 'sessions API unavailable in this environment')
    const body = await res.json()
    const session = body.sessions?.[0]
    test.skip(!session, 'No sessions in dev DB to exercise the happy path')

    await page.goto(`/sessions/${session.id}/summaries`)
    await dismissSplash(page)

    await expect(page.locator('[data-testid="session-summaries-page"]')).toBeVisible()
    await expect(page.locator('[data-testid="session-summaries-page--search"]')).toBeVisible()
    await expect(page.locator('[data-testid="session-summaries-page--tab-compactions"]')).toBeVisible()
    await expect(page.locator('[data-testid="session-summaries-page--tab-summaries"]')).toBeVisible()
    await expect(page.locator('[data-testid="session-summaries-page--tab-deleted"]')).toBeVisible()
    await expect(page.locator('[data-testid="session-summaries-page--tab-rehydrate"]')).toHaveCount(0)

    // Switch to the Summaries pane — should not surface a visible error.
    await page.locator('[data-testid="session-summaries-page--tab-summaries"]').click()
    await expectNoVisibleErrors(page)
  })

  test('session page exposes a Summaries launch link that navigates here', async ({ page, request }) => {
    const res = await request.get(`${apiBase}/sessions?limit=1`)
    test.skip(!res.ok(), 'sessions API unavailable in this environment')
    const body = await res.json()
    const session = body.sessions?.[0]
    test.skip(!session, 'No sessions in dev DB to exercise the launch link')

    await page.goto(`/sessions/${session.id}`)
    await dismissSplash(page)

    const link = page.locator('[data-testid="session-page--summaries-link"]')
    await expect(link).toBeVisible()
    await link.click()

    await expect(page).toHaveURL(new RegExp(`/sessions/${session.id}/summaries$`))
    await expect(page.locator('[data-testid="session-summaries-page"]')).toBeVisible()
  })
})
